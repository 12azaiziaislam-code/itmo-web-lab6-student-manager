import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { createCsvParserTransform, CsvParseError } from './csvParser.js';
import { validateStudentRecord } from './studentValidator.js';
import { computeRowHash } from './rowHash.js';

if (!parentPort) {
  throw new Error('importWorker.js must be executed inside a worker_threads Worker');
}

const config = {
  jobId: workerData.jobId,
  filePath: workerData.filePath,
  javaBaseUrl: String(workerData.javaBaseUrl).replace(/\/$/, ''),
  delimiter: workerData.delimiter ?? 'auto',
  maxRows: workerData.maxRows ?? 10_000,
  maxFieldLength: workerData.maxFieldLength ?? 4096,
  concurrency: Math.max(1, Math.min(Number(workerData.concurrency) || 4, 16)),
  requestTimeoutMs: workerData.requestTimeoutMs ?? 10_000,
  maxRetries: workerData.maxRetries ?? 2,
  retryBaseDelayMs: workerData.retryBaseDelayMs ?? 100,
  applyFrontendRules: workerData.applyFrontendRules ?? true,
  tokenWaitTimeoutMs: workerData.tokenWaitTimeoutMs ?? 300_000
};

let currentToken = workerData.accessToken;
let currentPhase = 'dry_run';
let cancelRequested = false;
let cancelReason = null;
let dryRunData = null;

// Single-flight gate for WAITING_FOR_TOKEN so concurrent workers pause together
let tokenWaitState = null;

const activeAbortControllers = new Set();

function post(msg) {
  parentPort.postMessage({ jobId: config.jobId, ...msg });
}

class WorkerJobError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'WorkerJobError';
    this.code = code;
    this.status = options.status ?? null;
  }
}

function sleepCancelable(ms) {
  if (cancelRequested) {
    return Promise.reject(new WorkerJobError('CANCELLED', cancelReason || 'Import cancelled'));
  }

  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    activeAbortControllers.add(controller);

    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);

    const onAbort = () => {
      cleanup();
      reject(new WorkerJobError('CANCELLED', cancelReason || 'Import cancelled'));
    };

    const cleanup = () => {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
      activeAbortControllers.delete(controller);
    };

    controller.signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Pauses the job as WAITING_FOR_TOKEN when Java returns 401.
 * Never uses any refresh token; waits for Main Thread to deliver a fresh access token.
 */
function waitForFreshToken(expiredToken) {
  if (cancelRequested) {
    return Promise.reject(new WorkerJobError('CANCELLED', cancelReason || 'Import cancelled'));
  }

  if (currentToken && currentToken !== expiredToken) {
    return Promise.resolve(currentToken);
  }

  if (!tokenWaitState) {
    let resolveFn;
    let rejectFn;
    const promise = new Promise((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const timer = setTimeout(() => {
      const state = tokenWaitState;
      tokenWaitState = null;
      state?.reject(
        new WorkerJobError(
          'TOKEN_EXPIRED',
          `Timed out waiting for a refreshed access token after ${config.tokenWaitTimeoutMs}ms`,
          { status: 401 }
        )
      );
    }, config.tokenWaitTimeoutMs);

    tokenWaitState = {
      expiredToken,
      promise,
      resolve(newToken) {
        clearTimeout(timer);
        resolveFn(newToken);
      },
      reject(err) {
        clearTimeout(timer);
        rejectFn(err);
      }
    };

    post({
      type: 'waiting_for_token',
      phase: currentPhase,
      state: 'waiting_for_token',
      reason: 'Access token expired (Java returned HTTP 401). Please send a fresh access token.'
    });
  }

  return tokenWaitState.promise;
}

function resumeWithNewToken(newAccessToken) {
  if (!newAccessToken || typeof newAccessToken !== 'string') return;
  currentToken = newAccessToken;

  if (tokenWaitState) {
    const state = tokenWaitState;
    tokenWaitState = null;
    post({
      type: 'progress',
      phase: currentPhase,
      state: currentPhase === 'dry_run' ? 'validating' : 'running',
      resumedFromTokenWait: true
    });
    state.resolve(newAccessToken);
  }
}

async function fetchJavaOnce({ method, pathSuffix, body, headers = {}, allowAbortOnCancel = false }) {
  const url = `${config.javaBaseUrl}${pathSuffix}`;
  const controller = new AbortController();
  let timedOut = false;

  if (allowAbortOnCancel) {
    activeAbortControllers.add(controller);
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, config.requestTimeoutMs);

  const tokenUsed = currentToken;
  const reqHeaders = {
    Authorization: `Bearer ${tokenUsed}`,
    Accept: 'application/json',
    'X-Correlation-Id': config.jobId,
    ...headers
  };

  if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
  }

  try {
    const response = await fetch(url, {
      method,
      headers: reqHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });

    let data = null;
    const contentType = response.headers.get('content-type') || '';
    if (response.status !== 204 && contentType.includes('application/json')) {
      data = await response.json().catch(() => null);
    }

    return { ok: response.ok, status: response.status, data, tokenUsed, ambiguous: false };
  } catch (err) {
    if (allowAbortOnCancel && cancelRequested) {
      throw new WorkerJobError('CANCELLED', cancelReason || 'Import cancelled', { cause: err });
    }
    return {
      ok: false,
      status: 0,
      data: null,
      tokenUsed,
      ambiguous: true,
      timedOut,
      networkError: err
    };
  } finally {
    clearTimeout(timer);
    if (allowAbortOnCancel) {
      activeAbortControllers.delete(controller);
    }
  }
}

/**
 * Idempotent GET/PUT request helper:
 * - Pauses on 401 (WAITING_FOR_TOKEN) and resumes once fresh token arrives
 * - Aborts job on 403 (FORBIDDEN)
 * - Retries transient 5xx / timeout / network errors up to config.maxRetries
 */
async function callIdempotentJava({ method, pathSuffix, body, headers = {}, allowAbortOnCancel = false }) {
  let attempt = 0;

  while (true) {
    if (cancelRequested && allowAbortOnCancel) {
      throw new WorkerJobError('CANCELLED', cancelReason || 'Import cancelled');
    }

    const res = await fetchJavaOnce({ method, pathSuffix, body, headers, allowAbortOnCancel });

    if (res.status === 401) {
      await waitForFreshToken(res.tokenUsed);
      continue;
    }

    if (res.status === 403) {
      throw new WorkerJobError('FORBIDDEN', 'ADMIN role is required by Java backend', { status: 403 });
    }

    const isRetryable = res.ambiguous || res.status >= 500;
    if (isRetryable && attempt < config.maxRetries) {
      attempt += 1;
      await sleepCancelable(config.retryBaseDelayMs * attempt);
      continue;
    }

    return res;
  }
}

async function fetchExistingStudent(isuId, allowAbortOnCancel = true) {
  const res = await callIdempotentJava({
    method: 'GET',
    pathSuffix: `/students/${encodeURIComponent(isuId)}`,
    allowAbortOnCancel
  });

  if (res.status === 404) {
    return { exists: false, student: null, rowHash: null };
  }
  if (res.ok && res.data) {
    return {
      exists: true,
      student: res.data,
      rowHash: computeRowHash(res.data)
    };
  }

  throw new WorkerJobError(
    'UPSTREAM_UNAVAILABLE',
    `Failed to read student ${isuId} from Java backend (HTTP ${res.status || 'network'})`,
    { status: res.status }
  );
}

/**
 * Bounded-concurrency async worker pool.
 */
async function runWithConcurrency(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function lane() {
    while (true) {
      if (cancelRequested) return;
      const idx = nextIndex++;
      if (idx >= items.length) return;
      results[idx] = await workerFn(items[idx], idx);
    }
  }

  const laneCount = Math.min(concurrency, Math.max(items.length, 1));
  await Promise.all(Array.from({ length: laneCount }, () => lane()));
  return results;
}

function extractJavaErrorMessage(data, fallback) {
  if (!data) return fallback;
  if (typeof data === 'string') return data;
  return data.message || data.error || fallback;
}

function buildDryRunSummary(rows) {
  const counts = {
    totalRows: rows.length,
    toCreate: 0,
    toUpdate: 0,
    unchanged: 0,
    duplicateInFile: 0,
    existingDifferent: 0,
    changedAfterExport: 0,
    deletedAfterExport: 0,
    validationErrors: 0
  };

  const conflicts = [];
  const errors = [];

  for (const row of rows) {
    switch (row.classification) {
      case 'TO_CREATE':
        counts.toCreate += 1;
        break;
      case 'TO_UPDATE':
        counts.toUpdate += 1;
        break;
      case 'UNCHANGED':
        counts.unchanged += 1;
        break;
      case 'DUPLICATE_IN_FILE':
        counts.duplicateInFile += 1;
        conflicts.push({
          lineNumber: row.lineNumber,
          isuId: row.student.isuId,
          type: 'DUPLICATE_IN_FILE',
          message: `Duplicate ISU ID ${row.student.isuId} appears on lines ${row.duplicateLines.join(', ')}`,
          duplicateLines: row.duplicateLines
        });
        break;
      case 'EXISTING_DIFFERENT':
        counts.existingDifferent += 1;
        conflicts.push({
          lineNumber: row.lineNumber,
          isuId: row.student.isuId,
          type: 'EXISTING_DIFFERENT',
          message: `Student ${row.student.isuId} already exists with different values (no rowHash in CSV)`,
          csvStudent: row.student,
          dbStudent: row.dbStudent
        });
        break;
      case 'CHANGED_AFTER_EXPORT':
        counts.changedAfterExport += 1;
        conflicts.push({
          lineNumber: row.lineNumber,
          isuId: row.student.isuId,
          type: 'CHANGED_AFTER_EXPORT',
          message: `Student ${row.student.isuId} was modified in DB after CSV export`,
          expectedRowHash: row.csvRowHash,
          actualRowHash: row.dbRowHash,
          csvStudent: row.student,
          dbStudent: row.dbStudent
        });
        break;
      case 'DELETED_AFTER_EXPORT':
        counts.deletedAfterExport += 1;
        conflicts.push({
          lineNumber: row.lineNumber,
          isuId: row.student.isuId,
          type: 'DELETED_AFTER_EXPORT',
          message: `Student ${row.student.isuId} was deleted from DB after CSV export`,
          expectedRowHash: row.csvRowHash,
          csvStudent: row.student
        });
        break;
      case 'VALIDATION_ERROR':
        counts.validationErrors += 1;
        errors.push({
          lineNumber: row.lineNumber,
          isuId: row.rawIsuId || null,
          code: row.errorCode || 'VALIDATION_ERROR',
          message: row.errorMessage,
          fields: row.fieldErrors || []
        });
        break;
      default:
        break;
    }
  }

  return { counts, conflicts, errors };
}

/**
 * Phase 1: Stream-parse CSV, validate every row, detect in-file duplicates,
 * and classify every row against current Java DB state (ZERO writes).
 */
async function runDryRun() {
  currentPhase = 'dry_run';
  const parsedRows = [];
  const parser = createCsvParserTransform({
    delimiter: config.delimiter,
    maxFieldLength: config.maxFieldLength,
    unescapeFormulas: true
  });

  let headerMeta = null;
  parser.on('headers', (meta) => {
    headerMeta = meta;
  });

  const readStream = createReadStream(config.filePath, { highWaterMark: 16 * 1024 });

  try {
    await pipeline(readStream, parser, async function (source) {
      for await (const item of source) {
        if (cancelRequested) {
          throw new WorkerJobError('CANCELLED', cancelReason || 'Import aborted before dry-run completed');
        }

        if (parsedRows.length >= config.maxRows) {
          throw new WorkerJobError(
            'LIMIT_EXCEEDED',
            `CSV exceeds maximum allowed limit of ${config.maxRows} rows`
          );
        }

        if (item.parseError) {
          parsedRows.push({
            lineNumber: item.lineNumber,
            rawIsuId: item.rawFields?.[0] || null,
            classification: 'VALIDATION_ERROR',
            errorCode: item.parseError.code,
            errorMessage: item.parseError.message,
            fieldErrors: []
          });
          continue;
        }

        const validation = validateStudentRecord(item.record, {
          applyFrontendRules: config.applyFrontendRules
        });

        if (!validation.valid) {
          parsedRows.push({
            lineNumber: item.lineNumber,
            rawIsuId: String(item.record?.isuId ?? '').trim() || null,
            classification: 'VALIDATION_ERROR',
            errorCode: 'VALIDATION_ERROR',
            errorMessage: validation.errors.map((e) => `${e.field}: ${e.message}`).join('; '),
            fieldErrors: validation.errors
          });
        } else {
          parsedRows.push({
            lineNumber: item.lineNumber,
            student: validation.student,
            csvRowHash: validation.csvRowHash,
            computedRowHash: validation.computedRowHash,
            classification: null,
            dbStudent: null,
            dbRowHash: null
          });
        }
      }
    });
  } catch (err) {
    if (err instanceof CsvParseError) {
      throw new WorkerJobError(err.code, err.message);
    }
    throw err;
  }

  // Detect duplicates inside the CSV file (mark ALL occurrences as DUPLICATE_IN_FILE)
  const linesByIsu = new Map();
  for (const row of parsedRows) {
    if (row.classification === 'VALIDATION_ERROR') continue;
    const id = row.student.isuId;
    if (!linesByIsu.has(id)) linesByIsu.set(id, []);
    linesByIsu.get(id).push(row.lineNumber);
  }

  const rowsToCheckInDb = [];
  for (const row of parsedRows) {
    if (row.classification === 'VALIDATION_ERROR') continue;
    const lines = linesByIsu.get(row.student.isuId);
    if (lines.length > 1) {
      row.classification = 'DUPLICATE_IN_FILE';
      row.duplicateLines = lines;
    } else {
      rowsToCheckInDb.push(row);
    }
  }

  let checked = 0;
  const totalToCheck = rowsToCheckInDb.length;

  await runWithConcurrency(rowsToCheckInDb, config.concurrency, async (row) => {
    const existing = await fetchExistingStudent(row.student.isuId, true);

    if (!existing.exists) {
      row.classification = row.csvRowHash ? 'DELETED_AFTER_EXPORT' : 'TO_CREATE';
    } else {
      row.dbStudent = existing.student;
      row.dbRowHash = existing.rowHash;

      if (row.computedRowHash === existing.rowHash) {
        row.classification = 'UNCHANGED';
      } else if (!row.csvRowHash) {
        row.classification = 'EXISTING_DIFFERENT';
      } else if (row.csvRowHash === existing.rowHash) {
        row.classification = 'TO_UPDATE';
      } else {
        row.classification = 'CHANGED_AFTER_EXPORT';
      }
    }

    checked += 1;
    if (checked % 25 === 0 || checked === totalToCheck) {
      post({
        type: 'progress',
        phase: 'dry_run',
        state: 'validating',
        processed: checked,
        total: totalToCheck
      });
    }
  });

  if (cancelRequested) {
    throw new WorkerJobError('CANCELLED', cancelReason || 'Import aborted during dry-run');
  }

  const { counts, conflicts, errors } = buildDryRunSummary(parsedRows);
  dryRunData = {
    headerMeta,
    rows: parsedRows,
    summary: counts,
    conflicts,
    errors
  };

  post({
    type: 'dry_run_complete',
    state: 'awaiting_confirmation',
    headerMeta,
    summary: counts,
    conflicts,
    errors
  });
}

/**
 * Safe POST helper: NEVER blindly retries POST!
 * After an ambiguous POST failure (timeout / network / 502 / 503 / 504),
 * re-reads GET /api/students/{isuId} to determine whether the write actually committed.
 */
async function postStudentSafely(row) {
  while (true) {
    const res = await fetchJavaOnce({
      method: 'POST',
      pathSuffix: '/students',
      body: row.student,
      allowAbortOnCancel: false
    });

    if (res.status === 401) {
      await waitForFreshToken(res.tokenUsed);
      continue;
    }

    if (res.status === 403) {
      throw new WorkerJobError('FORBIDDEN', 'ADMIN role is required by Java backend', { status: 403 });
    }

    if (res.status === 201 || res.status === 200) {
      return { outcome: 'CREATED' };
    }

    if (res.status === 409) {
      return {
        outcome: 'RACE_CONFLICT',
        message: extractJavaErrorMessage(res.data, 'Student was created concurrently (HTTP 409)')
      };
    }

    if (res.status === 422 || res.status === 400) {
      return {
        outcome: 'VALIDATION_ERROR',
        message: extractJavaErrorMessage(res.data, `Validation failed (HTTP ${res.status})`)
      };
    }

    // Ambiguous outcome (network drop, timeout, or 502/503/504): re-read before deciding!
    const isAmbiguous = res.ambiguous || res.status === 502 || res.status === 503 || res.status === 504;
    if (isAmbiguous) {
      const check = await fetchExistingStudent(row.student.isuId, false);
      if (check.exists) {
        if (check.rowHash === row.computedRowHash) {
          return { outcome: 'CREATED', recoveredAfterAmbiguousPost: true };
        }
        return {
          outcome: 'RACE_CONFLICT',
          message: 'Ambiguous POST followed by GET found different record in DB'
        };
      }

      // Confirmed 404 (not created): report clean row error rather than blindly duplicating
      return {
        outcome: 'UPSTREAM_ERROR',
        message: `POST failed ambiguously (${res.status || 'network/timeout'}) and re-read confirmed record was not created`
      };
    }

    return {
      outcome: 'UPSTREAM_ERROR',
      message: extractJavaErrorMessage(res.data, `Java backend error (HTTP ${res.status})`)
    };
  }
}

async function putStudentWithOptionalPrecondition(row, expectedRowHash) {
  const { isuId, ...updateBody } = row.student;
  const headers = expectedRowHash ? { 'If-Match': expectedRowHash } : {};

  const res = await callIdempotentJava({
    method: 'PUT',
    pathSuffix: `/students/${encodeURIComponent(isuId)}`,
    body: updateBody,
    headers,
    allowAbortOnCancel: false
  });

  if (res.ok) {
    return { outcome: 'UPDATED' };
  }

  if (res.status === 412 || res.status === 409) {
    return {
      outcome: 'RACE_CONFLICT',
      message: extractJavaErrorMessage(
        res.data,
        `Record ${isuId} changed concurrently before update (HTTP ${res.status})`
      )
    };
  }

  if (res.status === 404) {
    return {
      outcome: 'RACE_CONFLICT',
      message: extractJavaErrorMessage(
        res.data,
        `Record ${isuId} was deleted concurrently before update (HTTP 404)`
      )
    };
  }

  if (res.status === 422 || res.status === 400) {
    return {
      outcome: 'VALIDATION_ERROR',
      message: extractJavaErrorMessage(res.data, `Validation failed (HTTP ${res.status})`)
    };
  }

  return {
    outcome: 'UPSTREAM_ERROR',
    message: extractJavaErrorMessage(res.data, `Java backend error (HTTP ${res.status || 'network'})`)
  };
}

/**
 * Phase 2: Commit actionable rows according to policy ("skip" | "overwrite").
 * Never writes UNCHANGED, VALIDATION_ERROR, or DUPLICATE_IN_FILE rows.
 */
async function runCommit(policy) {
  if (!dryRunData) {
    throw new WorkerJobError('INVALID_STATE', 'Cannot commit before dry-run completes');
  }
  if (policy !== 'skip' && policy !== 'overwrite') {
    throw new WorkerJobError('INVALID_PAYLOAD', `Invalid commit policy "${policy}". Allowed: "skip" or "overwrite"`);
  }

  currentPhase = 'commit';
  const { rows } = dryRunData;

  const summary = {
    totalRows: rows.length,
    created: 0,
    updated: 0,
    unchanged: 0,
    skipped: 0,
    conflicts: 0,
    errors: 0,
    notProcessedDueToCancel: 0
  };

  const finalConflicts = [];
  const finalErrors = [];
  const actionable = [];

  for (const row of rows) {
    switch (row.classification) {
      case 'UNCHANGED':
        summary.unchanged += 1;
        break;
      case 'VALIDATION_ERROR':
        summary.errors += 1;
        finalErrors.push({
          lineNumber: row.lineNumber,
          isuId: row.rawIsuId || null,
          code: row.errorCode || 'VALIDATION_ERROR',
          message: row.errorMessage,
          fields: row.fieldErrors || []
        });
        break;
      case 'DUPLICATE_IN_FILE':
        summary.conflicts += 1;
        finalConflicts.push({
          lineNumber: row.lineNumber,
          isuId: row.student.isuId,
          type: 'DUPLICATE_IN_FILE',
          action: 'skipped',
          message: `Duplicate ISU ID ${row.student.isuId} on lines ${row.duplicateLines.join(', ')}`
        });
        break;
      case 'TO_CREATE':
        actionable.push({ row, action: 'CREATE', expectedHash: null });
        break;
      case 'TO_UPDATE':
        actionable.push({ row, action: 'UPDATE', expectedHash: row.csvRowHash });
        break;
      case 'EXISTING_DIFFERENT':
      case 'CHANGED_AFTER_EXPORT':
        if (policy === 'overwrite') {
          actionable.push({ row, action: 'UPDATE', expectedHash: null });
        } else {
          summary.skipped += 1;
          summary.conflicts += 1;
          finalConflicts.push({
            lineNumber: row.lineNumber,
            isuId: row.student.isuId,
            type: row.classification,
            action: 'skipped',
            message:
              row.classification === 'CHANGED_AFTER_EXPORT'
                ? 'Skipped: record changed in DB after export'
                : 'Skipped: record already exists in DB with different values'
          });
        }
        break;
      case 'DELETED_AFTER_EXPORT':
        if (policy === 'overwrite') {
          actionable.push({ row, action: 'CREATE', expectedHash: null });
        } else {
          summary.skipped += 1;
          summary.conflicts += 1;
          finalConflicts.push({
            lineNumber: row.lineNumber,
            isuId: row.student.isuId,
            type: 'DELETED_AFTER_EXPORT',
            action: 'skipped',
            message: 'Skipped: record was deleted from DB after export'
          });
        }
        break;
      default:
        break;
    }
  }

  let processed = 0;
  const totalActionable = actionable.length;

  await runWithConcurrency(actionable, config.concurrency, async (task) => {
    const { row, action, expectedHash } = task;
    const outcome =
      action === 'CREATE'
        ? await postStudentSafely(row)
        : await putStudentWithOptionalPrecondition(row, expectedHash);

    if (outcome.outcome === 'CREATED') {
      summary.created += 1;
    } else if (outcome.outcome === 'UPDATED') {
      summary.updated += 1;
    } else if (outcome.outcome === 'RACE_CONFLICT') {
      summary.conflicts += 1;
      finalConflicts.push({
        lineNumber: row.lineNumber,
        isuId: row.student.isuId,
        type: 'RACE_CONFLICT',
        action: 'failed',
        message: outcome.message
      });
    } else if (outcome.outcome === 'VALIDATION_ERROR') {
      summary.errors += 1;
      finalErrors.push({
        lineNumber: row.lineNumber,
        isuId: row.student.isuId,
        code: 'VALIDATION_ERROR',
        message: outcome.message
      });
    } else {
      summary.errors += 1;
      finalErrors.push({
        lineNumber: row.lineNumber,
        isuId: row.student.isuId,
        code: 'UPSTREAM_ERROR',
        message: outcome.message
      });
    }

    processed += 1;
    if (processed % 10 === 0 || processed === totalActionable) {
      post({
        type: 'progress',
        phase: 'commit',
        state: 'running',
        processed,
        total: totalActionable,
        counts: { ...summary }
      });
    }
  });

  if (cancelRequested) {
    summary.notProcessedDueToCancel = Math.max(0, totalActionable - processed);
    post({
      type: 'done',
      state: 'cancelled',
      summary,
      conflicts: finalConflicts,
      errors: finalErrors
    });
    parentPort.close();
    return;
  }

  const hasIssues = finalErrors.length > 0 || finalConflicts.some((c) => c.action === 'failed');
  post({
    type: 'done',
    state: hasIssues ? 'completed_with_errors' : 'completed',
    summary,
    conflicts: finalConflicts,
    errors: finalErrors
  });
  parentPort.close();
}

parentPort.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return;

  try {
    if (msg.type === 'start_dry_run') {
      await runDryRun();
    } else if (msg.type === 'commit') {
      await runCommit(msg.policy);
    } else if (msg.type === 'token_update') {
      resumeWithNewToken(msg.accessToken);
    } else if (msg.type === 'cancel') {
      cancelRequested = true;
      cancelReason = msg.reason || 'Cancelled by user';

      for (const ctrl of activeAbortControllers) {
        ctrl.abort();
      }
      activeAbortControllers.clear();

      if (tokenWaitState) {
        const state = tokenWaitState;
        tokenWaitState = null;
        state.reject(new WorkerJobError('CANCELLED', cancelReason));
      }

      // If waiting for confirmation (no active loop), abort immediately with 0 writes
      if (currentPhase === 'dry_run' && dryRunData) {
        post({
          type: 'done',
          state: 'aborted',
          summary: {
            totalRows: dryRunData.rows.length,
            created: 0,
            updated: 0,
            unchanged: 0,
            skipped: 0,
            conflicts: dryRunData.conflicts.length,
            errors: dryRunData.errors.length
          },
          conflicts: dryRunData.conflicts,
          errors: dryRunData.errors
        });
        parentPort.close();
      }
    }
  } catch (err) {
    if (err instanceof WorkerJobError && err.code === 'CANCELLED') {
      if (currentPhase === 'dry_run') {
        post({
          type: 'done',
          state: 'aborted',
          summary: { totalRows: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, conflicts: 0, errors: 0 },
          conflicts: [],
          errors: []
        });
      } else {
        post({
          type: 'done',
          state: 'cancelled',
          summary: { totalRows: dryRunData?.rows?.length ?? 0, created: 0, updated: 0, unchanged: 0, skipped: 0, conflicts: 0, errors: 0 },
          conflicts: [],
          errors: []
        });
      }
      parentPort.close();
      return;
    }

    const code = err instanceof WorkerJobError ? err.code : 'INTERNAL_ERROR';
    post({
      type: 'failed',
      code,
      message: err?.message || 'Import worker failed'
    });
    parentPort.close();
  }
});