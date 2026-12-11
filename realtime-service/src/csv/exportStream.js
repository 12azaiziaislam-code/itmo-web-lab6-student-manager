import { createHash } from 'node:crypto';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  assertValidDelimiter,
  formatCsvHeader,
  formatStudentCsvRow,
  splitUtf8ByMaxBytes
} from './csvFormat.js';

export const DEFAULT_EXPORT_LIMITS = Object.freeze({
  pageSize: 100,
  chunkSize: 16 * 1024,
  windowSize: 4,
  bufferedHighWaterMark: 64 * 1024,
  ackTimeoutMs: 30_000,
  requestTimeoutMs: 10_000,
  maxRetries: 2,
  retryBaseDelayMs: 150
});

const ALLOWED_FILTER_KEYS = Object.freeze([
  'search',
  'q',
  'fullName',
  'name',
  'group',
  'isuId',
  'isu',
  'dormitoryNumber',
  'dormitory',
  'room',
  'accommodationPeriod',
  'accommodationFrom',
  'accommodationTo',
  'isInternational',
  'notes'
]);

export class ExportError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'ExportError';
    this.code = code;
    this.status = options.status ?? null;
    this.retryable = Boolean(options.retryable);
    this.partialStats = options.partialStats ?? null;
  }
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(new ExportError('CANCELLED', 'Export was cancelled'));
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);

    const onAbort = () => {
      cleanup();
      reject(new ExportError('CANCELLED', 'Export was cancelled'));
    };

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createRequestSignal(parentSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => {
    controller.abort(parentSignal.reason);
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new ExportError('UPSTREAM_TIMEOUT', `Java backend request timed out after ${timeoutMs}ms`, { retryable: true }));
  }, timeoutMs);

  return {
    signal: controller.signal,
    wasTimedOut: () => timedOut,
    cleanup() {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    }
  };
}

function buildStudentsPageUrl(javaBaseUrl, { filters, limit, offset, afterIsuId }) {
  const base = javaBaseUrl.replace(/\/$/, '');
  const url = new URL(`${base}/students`);

  if (filters && typeof filters === 'object') {
    for (const key of ALLOWED_FILTER_KEYS) {
      const val = filters[key];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        url.searchParams.set(key, String(val).trim());
      }
    }
  }

  url.searchParams.set('sortBy', 'isuId');
  url.searchParams.set('order', 'asc');
  url.searchParams.set('limit', String(limit));

  if (afterIsuId) {
    url.searchParams.set('afterIsuId', afterIsuId);
    url.searchParams.set('offset', '0');
  } else {
    url.searchParams.set('offset', String(offset));
  }

  return url.toString();
}

async function fetchPageWithRetry({
  url,
  getAccessToken,
  requestTimeoutMs,
  maxRetries,
  retryBaseDelayMs,
  signal,
  fetchImpl
}) {
  let attempt = 0;

  while (true) {
    if (signal?.aborted) {
      throw new ExportError('CANCELLED', 'Export was cancelled');
    }

    const token = typeof getAccessToken === 'function' ? getAccessToken() : getAccessToken;
    if (!token) {
      throw new ExportError('UNAUTHORIZED', 'Access token is missing', { status: 401 });
    }

    const req = createRequestSignal(signal, requestTimeoutMs);

    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json'
        },
        signal: req.signal
      });

      if (response.status === 401) {
        throw new ExportError('TOKEN_EXPIRED', 'Access token expired or rejected by Java backend', {
          status: 401,
          retryable: true
        });
      }

      if (response.status === 403) {
        throw new ExportError('FORBIDDEN', 'Insufficient permissions to export students', {
          status: 403,
          retryable: false
        });
      }

      if (response.status >= 500) {
        const err = new ExportError(
          'UPSTREAM_UNAVAILABLE',
          `Java backend returned HTTP ${response.status}`,
          { status: response.status, retryable: true }
        );
        if (attempt < maxRetries) {
          attempt += 1;
          req.cleanup();
          await sleepAbortable(retryBaseDelayMs * attempt, signal);
          continue;
        }
        throw err;
      }

      if (!response.ok) {
        throw new ExportError(
          'UPSTREAM_ERROR',
          `Java backend returned unexpected HTTP ${response.status}`,
          { status: response.status, retryable: false }
        );
      }

      const items = await response.json();
      if (!Array.isArray(items)) {
        throw new ExportError('UPSTREAM_ERROR', 'Java backend returned non-array student list');
      }

      const totalHeader = response.headers?.get?.('x-total-count');
      const totalCount =
        totalHeader !== null && totalHeader !== undefined && totalHeader !== ''
          ? Number(totalHeader)
          : null;

      return {
        items,
        totalCount: Number.isFinite(totalCount) ? totalCount : null
      };
    } catch (err) {
      if (err instanceof ExportError) {
        throw err;
      }

      if (signal?.aborted) {
        throw new ExportError('CANCELLED', 'Export was cancelled', { cause: err });
      }

      if (req.wasTimedOut()) {
        const timeoutErr = new ExportError(
          'UPSTREAM_TIMEOUT',
          `Java backend request timed out after ${requestTimeoutMs}ms`,
          { retryable: true, cause: err }
        );
        if (attempt < maxRetries) {
          attempt += 1;
          req.cleanup();
          await sleepAbortable(retryBaseDelayMs * attempt, signal);
          continue;
        }
        throw timeoutErr;
      }

      if (attempt < maxRetries) {
        attempt += 1;
        req.cleanup();
        await sleepAbortable(retryBaseDelayMs * attempt, signal);
        continue;
      }

      throw new ExportError('UPSTREAM_UNAVAILABLE', `Failed to reach Java backend: ${err.message}`, {
        retryable: true,
        cause: err
      });
    } finally {
      req.cleanup();
    }
  }
}

/**
 * Async generator source reading students from Java backend page-by-page.
 * Because it yields one student at a time and Readable.from uses highWaterMark: 1,
 * it will NOT fetch the next page while downstream backpressure is active.
 */
export async function* fetchStudentsPages({
  javaBaseUrl,
  getAccessToken,
  filters = {},
  pageSize = DEFAULT_EXPORT_LIMITS.pageSize,
  requestTimeoutMs = DEFAULT_EXPORT_LIMITS.requestTimeoutMs,
  maxRetries = DEFAULT_EXPORT_LIMITS.maxRetries,
  retryBaseDelayMs = DEFAULT_EXPORT_LIMITS.retryBaseDelayMs,
  useKeyset = false,
  signal,
  fetchImpl = fetch,
  stats
}) {
  const safeLimit = Math.max(1, Math.min(Number(pageSize) || 100, 100));
  let offset = 0;
  let lastEmittedIsuId = null;
  let previousTotal = null;
  let rewindsAtCurrentPosition = 0;
  const maxRewindsPerPosition = 2;

  while (true) {
    if (signal?.aborted) {
      throw new ExportError('CANCELLED', 'Export was cancelled');
    }

    const url = buildStudentsPageUrl(javaBaseUrl, {
      filters,
      limit: safeLimit,
      offset,
      afterIsuId: useKeyset ? lastEmittedIsuId : null
    });

    const { items, totalCount } = await fetchPageWithRetry({
      url,
      getAccessToken,
      requestTimeoutMs,
      maxRetries,
      retryBaseDelayMs,
      signal,
      fetchImpl
    });

    if (stats) {
      stats.pagesFetched += 1;
      if (stats.totalEstimate === null && totalCount !== null) {
        stats.totalEstimate = totalCount;
      }
    }

    // Handle concurrent data changes under offset pagination:
    // If totalCount shrank mid-export, earlier rows may have been deleted and
    // current offset may have skipped boundary rows -> rewind once and dedupe via lastEmittedIsuId.
    if (
      !useKeyset &&
      offset > 0 &&
      previousTotal !== null &&
      totalCount !== null &&
      totalCount < previousTotal &&
      rewindsAtCurrentPosition < maxRewindsPerPosition
    ) {
      const delta = previousTotal - totalCount;
      offset = Math.max(0, offset - delta);
      previousTotal = totalCount;
      rewindsAtCurrentPosition += 1;
      if (stats) {
        stats.dataChangedDuringExport = true;
        stats.rewindsPerformed += 1;
      }
      continue;
    }

    if (previousTotal !== null && totalCount !== null && totalCount !== previousTotal) {
      if (stats) stats.dataChangedDuringExport = true;
    }
    if (totalCount !== null) {
      previousTotal = totalCount;
    }

    if (items.length === 0) {
      break;
    }

    let emittedFromPage = 0;
    for (const student of items) {
      if (signal?.aborted) {
        throw new ExportError('CANCELLED', 'Export was cancelled');
      }

      const isuId = String(student.isuId ?? '').trim();
      if (lastEmittedIsuId !== null && isuId <= lastEmittedIsuId) {
        if (stats) {
          if (rewindsAtCurrentPosition === 0) {
            stats.dataChangedDuringExport = true;
            stats.duplicatesSkipped += 1;
          }
        }
        continue;
      }

      lastEmittedIsuId = isuId;
      emittedFromPage += 1;
      yield student;
    }

    rewindsAtCurrentPosition = 0;

    if (!useKeyset) {
      offset += items.length;
    }

    if (items.length < safeLimit) {
      break;
    }

    if (!useKeyset && totalCount !== null && offset >= totalCount) {
      break;
    }

    if (useKeyset && emittedFromPage === 0) {
      break;
    }
  }
}

/**
 * Transform stream converting student objects into RFC 4180 CSV line records.
 * Guarantees the CSV header (with optional UTF-8 BOM) is emitted even for 0 rows.
 */
export function createCsvRowTransform(options = {}) {
  const { delimiter = ',', includeBom = true, formulaGuard = true } = options;
  assertValidDelimiter(delimiter);

  let headerEmitted = false;

  return new Transform({
    writableObjectMode: true,
    readableObjectMode: true,
    writableHighWaterMark: 1,
    readableHighWaterMark: 1,

    transform(student, _encoding, callback) {
      try {
        if (!headerEmitted) {
          headerEmitted = true;
          const headerText = formatCsvHeader({ delimiter, includeBom });
          this.push({
            text: headerText,
            byteLength: Buffer.byteLength(headerText, 'utf8'),
            rowCount: 0
          });
        }

        const rowText = formatStudentCsvRow(student, { delimiter, formulaGuard });
        this.push({
          text: rowText,
          byteLength: Buffer.byteLength(rowText, 'utf8'),
          rowCount: 1
        });
        callback();
      } catch (err) {
        callback(err);
      }
    },

    flush(callback) {
      try {
        if (!headerEmitted) {
          headerEmitted = true;
          const headerText = formatCsvHeader({ delimiter, includeBom });
          this.push({
            text: headerText,
            byteLength: Buffer.byteLength(headerText, 'utf8'),
            rowCount: 0
          });
        }
        callback();
      } catch (err) {
        callback(err);
      }
    }
  });
}

/**
 * Pluggable Writable sink with real dual-layer backpressure:
 * 1) Sliding ACK window (seq / ackSeq) when useAckWindow is true.
 * 2) Transport bufferedAmount / waitForDrain check.
 * 3) Async sink.sendChunk() awaiting.
 *
 * Sink Interface:
 * {
 *   sendChunk(chunk: { seq, data, byteLength, rowsInChunk, rowsSent, totalEstimate }): void | Promise<void>,
 *   getBufferedAmount?(): number,
 *   waitForDrain?(signal: AbortSignal): Promise<void>,
 *   onComplete?(summary): void | Promise<void>
 * }
 */
export function createExportSinkWritable(sink, options = {}) {
  if (!sink || typeof sink.sendChunk !== 'function') {
    throw new TypeError('Export sink must implement sendChunk(chunk)');
  }

  const {
    chunkSize = DEFAULT_EXPORT_LIMITS.chunkSize,
    windowSize = DEFAULT_EXPORT_LIMITS.windowSize,
    useAckWindow = false,
    bufferedHighWaterMark = DEFAULT_EXPORT_LIMITS.bufferedHighWaterMark,
    ackTimeoutMs = DEFAULT_EXPORT_LIMITS.ackTimeoutMs,
    drainPollMs = 15,
    signal,
    stats
  } = options;

  const hash = createHash('sha256');
  let nextSeq = 0;
  let lastAckedSeq = -1;
  let pendingText = '';
  let pendingBytes = 0;
  let pendingRows = 0;
  let totalRows = 0;
  let totalBytes = 0;
  let maxInFlight = 0;
  let ackWaiter = null;

  function inFlightCount() {
    return nextSeq - 1 - lastAckedSeq;
  }

  function wakeAckWaiter() {
    if (ackWaiter && ackWaiter.predicate()) {
      const resolve = ackWaiter.resolve;
      ackWaiter.cleanup();
      ackWaiter = null;
      resolve();
    }
  }

  function rejectAckWaiter(err) {
    if (ackWaiter) {
      const reject = ackWaiter.reject;
      ackWaiter.cleanup();
      ackWaiter = null;
      reject(err);
    }
  }

  function waitForCondition(predicate, timeoutMessage) {
    if (signal?.aborted) {
      return Promise.reject(new ExportError('CANCELLED', 'Export was cancelled'));
    }
    if (predicate()) {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        ackWaiter = null;
        reject(new ExportError('BACKPRESSURE_TIMEOUT', timeoutMessage, { retryable: true }));
      }, ackTimeoutMs);

      const onAbort = () => {
        cleanup();
        ackWaiter = null;
        reject(new ExportError('CANCELLED', 'Export was cancelled'));
      };

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };

      signal?.addEventListener('abort', onAbort, { once: true });
      ackWaiter = { predicate, resolve, reject, cleanup };
    });
  }

  async function waitForTransportBackpressure() {
    if (typeof sink.getBufferedAmount !== 'function') {
      return;
    }

    const deadline = Date.now() + ackTimeoutMs;
    while (sink.getBufferedAmount() >= bufferedHighWaterMark) {
      if (signal?.aborted) {
        throw new ExportError('CANCELLED', 'Export was cancelled');
      }
      if (Date.now() >= deadline) {
        throw new ExportError(
          'BACKPRESSURE_TIMEOUT',
          `Transport bufferedAmount stayed >= ${bufferedHighWaterMark} bytes for ${ackTimeoutMs}ms`,
          { retryable: true }
        );
      }

      if (typeof sink.waitForDrain === 'function') {
        await sink.waitForDrain(signal);
      } else {
        await sleepAbortable(drainPollMs, signal);
      }
    }
  }

  async function dispatchSlice(data, byteLength, rowsInChunk) {
    if (signal?.aborted) {
      throw new ExportError('CANCELLED', 'Export was cancelled');
    }

    if (useAckWindow) {
      await waitForCondition(
        () => inFlightCount() < windowSize,
        `Client did not ACK export chunks within ${ackTimeoutMs}ms`
      );
    }

    await waitForTransportBackpressure();

    const seq = nextSeq++;
    totalRows += rowsInChunk;
    totalBytes += byteLength;
    hash.update(data, 'utf8');

    if (useAckWindow) {
      const currentInFlight = inFlightCount();
      if (currentInFlight > maxInFlight) maxInFlight = currentInFlight;
    }

    if (stats) {
      stats.totalRows = totalRows;
      stats.totalBytes = totalBytes;
      stats.totalChunks = nextSeq;
      stats.maxInFlight = maxInFlight;
    }

    await sink.sendChunk({
      seq,
      data,
      byteLength,
      rowsInChunk,
      rowsSent: totalRows,
      totalEstimate: stats?.totalEstimate ?? null
    });
  }

  async function flushPending() {
    if (pendingBytes === 0) return;

    const data = pendingText;
    const byteLength = pendingBytes;
    const rowsInChunk = pendingRows;

    pendingText = '';
    pendingBytes = 0;
    pendingRows = 0;

    await dispatchSlice(data, byteLength, rowsInChunk);
  }

  const writable = new Writable({
    objectMode: true,
    highWaterMark: 1,

    async write(item, _encoding, callback) {
      try {
        if (pendingBytes > 0 && pendingBytes + item.byteLength > chunkSize) {
          await flushPending();
        }

        if (item.byteLength > chunkSize) {
          const slices = splitUtf8ByMaxBytes(item.text, chunkSize);
          for (let i = 0; i < slices.length; i += 1) {
            const slice = slices[i];
            const isLastSlice = i === slices.length - 1;
            await dispatchSlice(
              slice,
              Buffer.byteLength(slice, 'utf8'),
              isLastSlice ? item.rowCount : 0
            );
          }
        } else {
          pendingText += item.text;
          pendingBytes += item.byteLength;
          pendingRows += item.rowCount;

          if (pendingBytes >= chunkSize) {
            await flushPending();
          }
        }

        callback();
      } catch (err) {
        callback(err);
      }
    },

    async final(callback) {
      try {
        await flushPending();

        if (useAckWindow && nextSeq > 0) {
          await waitForCondition(
            () => lastAckedSeq >= nextSeq - 1,
            `Client did not ACK final export chunk within ${ackTimeoutMs}ms`
          );
        }

        const digest = hash.digest('hex');
        if (stats) {
          stats.sha256 = digest;
        }

        if (typeof sink.onComplete === 'function') {
          await sink.onComplete({
            totalRows,
            totalBytes,
            totalChunks: nextSeq,
            sha256: digest
          });
        }

        callback();
      } catch (err) {
        callback(err);
      }
    },

    destroy(err, callback) {
      rejectAckWaiter(err || new ExportError('CANCELLED', 'Export stream destroyed'));
      callback(err);
    }
  });

  return {
    writable,
    ack(ackSeq) {
      if (!Number.isInteger(ackSeq) || ackSeq < 0) return;
      if (ackSeq > lastAckedSeq) {
        lastAckedSeq = Math.min(ackSeq, nextSeq - 1);
        wakeAckWaiter();
      }
    },
    getMetrics() {
      return {
        totalRows,
        totalBytes,
        totalChunks: nextSeq,
        lastAckedSeq,
        inFlight: useAckWindow ? Math.max(0, inFlightCount()) : 0,
        maxInFlight
      };
    }
  };
}

/**
 * Orchestrates a complete streaming CSV export job using stream/promises pipeline.
 * Returns a controllable handle: { promise, ack(ackSeq), cancel(reason), getStats() }.
 */
export function createExportJob(options) {
  const {
    javaBaseUrl,
    getAccessToken,
    filters = {},
    delimiter = ',',
    includeBom = true,
    formulaGuard = true,
    pageSize = DEFAULT_EXPORT_LIMITS.pageSize,
    chunkSize = DEFAULT_EXPORT_LIMITS.chunkSize,
    windowSize = DEFAULT_EXPORT_LIMITS.windowSize,
    useAckWindow = false,
    bufferedHighWaterMark = DEFAULT_EXPORT_LIMITS.bufferedHighWaterMark,
    ackTimeoutMs = DEFAULT_EXPORT_LIMITS.ackTimeoutMs,
    requestTimeoutMs = DEFAULT_EXPORT_LIMITS.requestTimeoutMs,
    maxRetries = DEFAULT_EXPORT_LIMITS.maxRetries,
    retryBaseDelayMs = DEFAULT_EXPORT_LIMITS.retryBaseDelayMs,
    useKeyset = false,
    signal: externalSignal,
    sink,
    fetchImpl = fetch
  } = options;

  assertValidDelimiter(delimiter);

  const internalAbort = new AbortController();
  let cancelReason = null;

  const onExternalAbort = () => {
    cancelReason = externalSignal.reason?.message || 'Client disconnected or aborted';
    internalAbort.abort(new ExportError('CANCELLED', cancelReason));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const stats = {
    totalEstimate: null,
    totalRows: 0,
    totalBytes: 0,
    totalChunks: 0,
    pagesFetched: 0,
    maxInFlight: 0,
    dataChangedDuringExport: false,
    duplicatesSkipped: 0,
    rewindsPerformed: 0,
    sha256: null,
    delimiter,
    includeBom
  };

  const source = Readable.from(
    fetchStudentsPages({
      javaBaseUrl,
      getAccessToken,
      filters,
      pageSize,
      requestTimeoutMs,
      maxRetries,
      retryBaseDelayMs,
      useKeyset,
      signal: internalAbort.signal,
      fetchImpl,
      stats
    }),
    { objectMode: true, highWaterMark: 1 }
  );

  const transform = createCsvRowTransform({ delimiter, includeBom, formulaGuard });

  const sinkController = createExportSinkWritable(sink, {
    chunkSize,
    windowSize,
    useAckWindow,
    bufferedHighWaterMark,
    ackTimeoutMs,
    signal: internalAbort.signal,
    stats
  });

  const promise = pipeline(source, transform, sinkController.writable, {
    signal: internalAbort.signal
  })
    .then(() => ({ ...stats }))
    .catch((err) => {
      if (err instanceof ExportError) {
        err.partialStats = { ...stats };
        throw err;
      }
      if (internalAbort.signal.aborted || err?.code === 'ABORT_ERR' || err?.name === 'AbortError') {
        throw new ExportError('CANCELLED', cancelReason || 'Export was cancelled', {
          cause: err,
          partialStats: { ...stats }
        });
      }
      throw new ExportError('INTERNAL_ERROR', err?.message || 'Export pipeline failed', {
        cause: err,
        partialStats: { ...stats }
      });
    })
    .finally(() => {
      externalSignal?.removeEventListener('abort', onExternalAbort);
    });

  return {
    promise,
    ack: (ackSeq) => sinkController.ack(ackSeq),
    cancel(reason = 'Cancelled by caller') {
      if (!internalAbort.signal.aborted) {
        cancelReason = reason;
        internalAbort.abort(new ExportError('CANCELLED', reason));
      }
    },
    getStats: () => ({ ...stats, ...sinkController.getMetrics() })
  };
}