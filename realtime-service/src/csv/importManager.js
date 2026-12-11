import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createWriteStream } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { JobStore, NON_TERMINAL_STATES } from './jobStore.js';

export const DEFAULT_IMPORT_LIMITS = Object.freeze({
  maxFileBytes: 5 * 1024 * 1024,
  maxRows: 10_000,
  chunkSize: 32 * 1024,
  windowSize: 4,
  maxFieldLength: 4096,
  concurrency: 4,
  confirmationTtlMs: 10 * 60 * 1000,
  requestTimeoutMs: 10_000,
  maxRetries: 2,
  retryBaseDelayMs: 100,
  tokenWaitTimeoutMs: 300_000
});

export class ImportError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'ImportError';
    this.code = code;
    this.jobId = options.jobId ?? null;
  }
}
function closeWriteStream(ws) {
  if (!ws || ws.closed) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      ws.off('close', done);
      ws.off('error', done);
      resolve();
    };
    ws.once('close', done);
    ws.once('error', done);
    ws.destroy();
  });
}
/**
 * Manages background CSV import jobs, chunked uploads, worker_threads isolation,
 * RBAC/ownership, atomic persistence, and graceful recovery.
 *
 * Emits events:
 *  - 'job:event' ({ jobId, ownerUsername, event })
 */
export class ImportManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.javaBaseUrl = options.javaBaseUrl;
    this.store = new JobStore(options.storageDir);
    this.limits = { ...DEFAULT_IMPORT_LIMITS, ...(options.limits || {}) };
    this.applyFrontendRules = options.applyFrontendRules ?? true;
    this.workerUrl = options.workerUrl ?? new URL('./importWorker.js', import.meta.url);

    // Active runtime state (in-memory only; never persisted)
    this.activeJobId = null;
    this._shuttingDown = false;
    this.runtimes = new Map();
  }

  async init() {
    this._shuttingDown = false;
    return this.store.init();
  }

  _emitJobEvent(job, event) {
    this.emit('job:event', {
      jobId: job.jobId,
      ownerUsername: job.ownerUsername,
      event
    });
  }

  _assertAdmin(role) {
    if (role !== 'ADMIN') {
      throw new ImportError('FORBIDDEN', 'ADMIN role is required for CSV import');
    }
  }

  _getJobAndCheckOwner(jobId, username) {
    const job = this.store.get(jobId);
    if (!job) {
      throw new ImportError('NOT_FOUND', `Import job "${jobId}" not found`, { jobId });
    }
    if (job.ownerUsername !== username) {
      throw new ImportError('FORBIDDEN', `You do not own import job "${jobId}"`, { jobId });
    }
    return job;
  }

  async beginImport({ ownerUsername, ownerRole, accessToken, fileName, fileSize, delimiter = 'auto' }) {
    this._assertAdmin(ownerRole);

    if (!accessToken) {
      throw new ImportError('UNAUTHORIZED', 'Access token is required');
    }
    if (!fileName || typeof fileName !== 'string') {
      throw new ImportError('INVALID_PAYLOAD', 'fileName is required');
    }
    if (fileSize !== undefined && fileSize !== null) {
      if (!Number.isFinite(Number(fileSize)) || Number(fileSize) < 0) {
        throw new ImportError('INVALID_PAYLOAD', 'fileSize must be a non-negative number');
      }
      if (Number(fileSize) > this.limits.maxFileBytes) {
        throw new ImportError(
          'LIMIT_EXCEEDED',
          `File size exceeds maximum limit of ${this.limits.maxFileBytes} bytes`
        );
      }
    }
    if (!['auto', ',', ';'].includes(delimiter)) {
      throw new ImportError('INVALID_PAYLOAD', `Unsupported delimiter "${delimiter}"`);
    }

    if (this.activeJobId) {
      throw new ImportError('JOB_BUSY', `Another import job (${this.activeJobId}) is currently active`);
    }

    const jobId = randomUUID();
    const filePath = this.store.getTempFilePath(jobId);
    const now = new Date().toISOString();

    const job = {
      jobId,
      ownerUsername,
      fileName,
      fileSize: fileSize ?? null,
      delimiter,
      state: 'uploading',
      phase: 'uploading',
      policy: null,
      receivedBytes: 0,
      summary: null,
      conflicts: [],
      errors: [],
      error: null,
      createdAt: now,
      updatedAt: now
    };

    const writeStream = createWriteStream(filePath);
    this.activeJobId = jobId;
    this.runtimes.set(jobId, {
      filePath,
      writeStream,
      expectedSeq: 0,
      receivedBytes: 0,
      accessToken,
      worker: null,
      expectedTermination: false,
      ttlTimer: null
    });

    await this.store.save(job);

    return {
      jobId,
      chunkSize: this.limits.chunkSize,
      windowSize: this.limits.windowSize,
      maxFileBytes: this.limits.maxFileBytes,
      maxRows: this.limits.maxRows
    };
  }

  async appendChunk({ jobId, ownerUsername, seq, data, eof = false }) {
    const job = this._getJobAndCheckOwner(jobId, ownerUsername);
    const rt = this.runtimes.get(jobId);

    if (job.state !== 'uploading' || !rt || !rt.writeStream) {
      throw new ImportError('INVALID_STATE', `Job ${jobId} is not accepting upload chunks (state=${job.state})`, {
        jobId
      });
    }

    if (!Number.isInteger(seq) || seq !== rt.expectedSeq) {
      throw new ImportError(
        'OUT_OF_ORDER_CHUNK',
        `Expected chunk seq ${rt.expectedSeq}, received ${seq}`,
        { jobId }
      );
    }

    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8');
    if (rt.receivedBytes + buf.length > this.limits.maxFileBytes) {
      await this._failUpload(job, 'LIMIT_EXCEEDED', `Upload exceeded ${this.limits.maxFileBytes} bytes`);
      throw new ImportError(
        'LIMIT_EXCEEDED',
        `Upload exceeded maximum file size of ${this.limits.maxFileBytes} bytes`,
        { jobId }
      );
    }

    if (buf.length > 0) {
      await new Promise((resolve, reject) => {
        let writeFlushed = false;
        let drained = false;
        const finish = () => {
          if (writeFlushed && drained) resolve();
        };
        const ok = rt.writeStream.write(buf, (err) => {
          if (err) return reject(err);
          writeFlushed = true;
          finish();
        });
        if (ok) {
          drained = true;
          finish();
        } else {
          rt.writeStream.once('drain', () => {
            drained = true;
            finish();
          });
        }
      });
      rt.receivedBytes += buf.length;
    }

    rt.expectedSeq += 1;

    const ack = {
      jobId,
      ackSeq: seq,
      receivedBytes: rt.receivedBytes
    };

    if (eof) {
      await new Promise((resolve, reject) => {
        rt.writeStream.end((err) => (err ? reject(err) : resolve()));
      });
      rt.writeStream = null;

      job.receivedBytes = rt.receivedBytes;
      job.state = 'validating';
      job.phase = 'dry_run';
      job.updatedAt = new Date().toISOString();
      await this.store.save(job);

      this._spawnWorker(job, rt);
    }

    return ack;
  }

  async _failUpload(job, code, message) {
    const rt = this.runtimes.get(job.jobId);
    if (rt?.writeStream) {
      const ws = rt.writeStream;
      rt.writeStream = null;
      await closeWriteStream(ws);
    }
    job.state = 'failed';
    job.error = { code, message };
    job.updatedAt = new Date().toISOString();
    await this.store.save(job);
    await this._cleanupRuntime(job.jobId);
  }

  _spawnWorker(job, rt) {
    const worker = new Worker(this.workerUrl, {
      workerData: {
        jobId: job.jobId,
        filePath: rt.filePath,
        javaBaseUrl: this.javaBaseUrl,
        accessToken: rt.accessToken,
        delimiter: job.delimiter,
        maxRows: this.limits.maxRows,
        maxFieldLength: this.limits.maxFieldLength,
        concurrency: this.limits.concurrency,
        requestTimeoutMs: this.limits.requestTimeoutMs,
        maxRetries: this.limits.maxRetries,
        retryBaseDelayMs: this.limits.retryBaseDelayMs,
        applyFrontendRules: this.applyFrontendRules,
        tokenWaitTimeoutMs: this.limits.tokenWaitTimeoutMs
      }
    });

    rt.worker = worker;

    let messageChain = Promise.resolve();

    worker.on('message', (msg) => {
      if (this._shuttingDown) return;
      messageChain = messageChain
        .then(() => this._handleWorkerMessage(job.jobId, msg))
        .catch(() => {});
    });

    worker.on('error', (err) => {
      if (this._shuttingDown) return;
      messageChain = messageChain
        .then(() =>
          this._handleWorkerCrash(
            job.jobId,
            'WORKER_CRASHED',
            `Import worker threw an uncaught error: ${err?.message || 'unknown error'}`
          )
        )
        .catch(() => {});
    });

    worker.on('exit', (code) => {
      if (this._shuttingDown) return;
      messageChain = messageChain
        .then(async () => {
          const current = this.store.get(job.jobId);
          const runtime = this.runtimes.get(job.jobId);
          const isUnfinished = current && NON_TERMINAL_STATES.has(current.state);

          if (isUnfinished && !runtime?.expectedTermination) {
            await this._handleWorkerCrash(
              job.jobId,
              code === 0 ? 'WORKER_EXITED_EARLY' : 'WORKER_CRASHED',
              `Import worker exited unexpectedly with code ${code}`
            );
          } else {
            await this._cleanupRuntime(job.jobId);
          }
        })
        .catch(() => {});
    });

    worker.postMessage({ type: 'start_dry_run' });
  }

  async _handleWorkerMessage(jobId, msg) {
    if (this._shuttingDown) return;
    const job = this.store.get(jobId);
    const rt = this.runtimes.get(jobId);
    if (!job || !rt) return;

    const now = new Date().toISOString();

    if (msg.type === 'progress') {
      job.state = msg.state || job.state;
      job.phase = msg.phase || job.phase;
      job.updatedAt = now;
      await this.store.save(job);
      this._emitJobEvent(job, {
        type: 'import.progress',
        payload: {
          jobId,
          state: job.state,
          phase: job.phase,
          processed: msg.processed ?? null,
          total: msg.total ?? null,
          counts: msg.counts ?? null,
          resumedFromTokenWait: Boolean(msg.resumedFromTokenWait)
        }
      });
      return;
    }

    if (msg.type === 'waiting_for_token') {
      job.state = 'waiting_for_token';
      job.phase = msg.phase || job.phase;
      job.updatedAt = now;
      await this.store.save(job);
      this._emitJobEvent(job, {
        type: 'import.progress',
        payload: {
          jobId,
          state: 'waiting_for_token',
          phase: job.phase,
          reason: msg.reason
        }
      });
      return;
    }

    if (msg.type === 'dry_run_complete') {
      job.state = 'awaiting_confirmation';
      job.phase = 'dry_run';
      job.summary = msg.summary;
      job.conflicts = msg.conflicts;
      job.errors = msg.errors;
      job.updatedAt = now;
      await this.store.save(job);

      clearTimeout(rt.ttlTimer);
      rt.ttlTimer = setTimeout(() => {
        this.cancelImport({
          jobId,
          ownerUsername: job.ownerUsername,
          reason: 'Dry-run confirmation TTL expired'
        }).catch(() => {});
      }, this.limits.confirmationTtlMs);
      rt.ttlTimer.unref?.();

      this._emitJobEvent(job, {
        type: 'import.progress',
        payload: {
          jobId,
          state: 'awaiting_confirmation',
          phase: 'dry_run',
          dryRunReport: {
            summary: msg.summary,
            conflicts: msg.conflicts,
            errors: msg.errors
          }
        }
      });
      return;
    }

    if (msg.type === 'done') {
      rt.expectedTermination = true;
      job.state = msg.state;
      job.summary = msg.summary;
      job.conflicts = msg.conflicts || [];
      job.errors = msg.errors || [];
      job.updatedAt = now;
      await this.store.save(job);

      this._emitJobEvent(job, {
        type: 'import.done',
        payload: {
          jobId,
          state: job.state,
          summary: job.summary,
          conflicts: job.conflicts,
          errors: job.errors
        }
      });

      await this._cleanupRuntime(jobId);
      return;
    }

    if (msg.type === 'failed') {
      rt.expectedTermination = true;
      job.state = 'failed';
      job.error = { code: msg.code || 'INTERNAL_ERROR', message: msg.message || 'Import failed' };
      job.updatedAt = now;
      await this.store.save(job);

      this._emitJobEvent(job, {
        type: 'import.done',
        payload: {
          jobId,
          state: 'failed',
          error: job.error,
          summary: job.summary,
          conflicts: job.conflicts,
          errors: job.errors
        }
      });

      await this._cleanupRuntime(jobId);
    }
  }

  async _handleWorkerCrash(jobId, code, message) {
    if (this._shuttingDown) return;
    const job = this.store.get(jobId);
    if (!job || !NON_TERMINAL_STATES.has(job.state)) {
      await this._cleanupRuntime(jobId);
      return;
    }

    job.state = 'failed';
    job.error = { code, message };
    job.updatedAt = new Date().toISOString();
    await this.store.save(job);

    this._emitJobEvent(job, {
      type: 'import.done',
      payload: {
        jobId,
        state: 'failed',
        error: job.error,
        summary: job.summary,
        conflicts: job.conflicts,
        errors: job.errors
      }
    });

    await this._cleanupRuntime(jobId);
  }

  async commitImport({ jobId, ownerUsername, policy }) {
    const job = this._getJobAndCheckOwner(jobId, ownerUsername);
    const rt = this.runtimes.get(jobId);

    if (job.state !== 'awaiting_confirmation' || !rt?.worker) {
      throw new ImportError(
        'INVALID_STATE',
        `Job ${jobId} cannot be committed in state "${job.state}"`,
        { jobId }
      );
    }

    if (policy !== 'skip' && policy !== 'overwrite') {
      throw new ImportError('INVALID_PAYLOAD', `Invalid policy "${policy}". Allowed: "skip" or "overwrite"`, {
        jobId
      });
    }

    clearTimeout(rt.ttlTimer);
    rt.ttlTimer = null;

    job.state = 'running';
    job.phase = 'commit';
    job.policy = policy;
    job.updatedAt = new Date().toISOString();
    await this.store.save(job);

    rt.worker.postMessage({ type: 'commit', policy });

    return { jobId, state: 'running', policy };
  }

  async cancelImport({ jobId, ownerUsername, reason = 'Cancelled by user' }) {
    const job = this._getJobAndCheckOwner(jobId, ownerUsername);
    const rt = this.runtimes.get(jobId);

    if (!NON_TERMINAL_STATES.has(job.state)) {
      return { jobId, state: job.state };
    }

    if (job.state === 'uploading') {
      if (rt?.writeStream) {
        const ws = rt.writeStream;
        rt.writeStream = null;
        await closeWriteStream(ws);
      }
      job.state = 'aborted';
      job.updatedAt = new Date().toISOString();
      await this.store.save(job);
      await this._cleanupRuntime(jobId);

      this._emitJobEvent(job, {
        type: 'import.done',
        payload: {
          jobId,
          state: 'aborted',
          summary: { totalRows: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, conflicts: 0, errors: 0 },
          conflicts: [],
          errors: []
        }
      });

      return { jobId, state: 'aborted' };
    }

    if (rt?.worker) {
      clearTimeout(rt.ttlTimer);
      rt.ttlTimer = null;
      rt.worker.postMessage({ type: 'cancel', reason });
      return { jobId, state: job.phase === 'dry_run' ? 'aborting' : 'cancelling' };
    }

    return { jobId, state: job.state };
  }

  updateToken({ jobId, ownerUsername, accessToken }) {
    const job = this._getJobAndCheckOwner(jobId, ownerUsername);
    const rt = this.runtimes.get(jobId);

    if (!accessToken || typeof accessToken !== 'string') {
      throw new ImportError('INVALID_PAYLOAD', 'accessToken is required', { jobId });
    }
    if (!rt) {
      throw new ImportError('INVALID_STATE', `Job ${jobId} is no longer active`, { jobId });
    }

    rt.accessToken = accessToken;
    if (rt.worker) {
      rt.worker.postMessage({ type: 'token_update', accessToken });
    }
    return { jobId, state: job.state, updated: true };
  }

  getJobStatus({ jobId, ownerUsername }) {
    return this._getJobAndCheckOwner(jobId, ownerUsername);
  }

  _getActiveWorker(jobId) {
    return this.runtimes.get(jobId)?.worker ?? null;
  }

  async _cleanupRuntime(jobId) {
    const rt = this.runtimes.get(jobId);
    if (!rt) return;

    clearTimeout(rt.ttlTimer);
    rt.ttlTimer = null;
    this.runtimes.delete(jobId);

    if (this.activeJobId === jobId) {
      this.activeJobId = null;
    }

    if (rt.writeStream) {
      const ws = rt.writeStream;
      rt.writeStream = null;
      await closeWriteStream(ws);
    }

    await this.store.removeTempFile(rt.filePath);
  }

  async shutdown() {
    this._shuttingDown = true;
    const terminations = [];
    for (const [, rt] of this.runtimes.entries()) {
      clearTimeout(rt.ttlTimer);
      rt.ttlTimer = null;
      if (rt.worker) {
        rt.expectedTermination = true;
        terminations.push(rt.worker.terminate().catch(() => {}));
      }
      if (rt.writeStream) {
        rt.writeStream.destroy();
        rt.writeStream = null;
      }
    }
    await Promise.all(terminations);
    this.runtimes.clear();
    this.activeJobId = null;
    await this.store.flush();
  }
}