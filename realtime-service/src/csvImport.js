import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';

const MAX_FILE_BYTES = 5 * 1024 * 1024;

export function createCsvImportManager(javaApiUrl) {
  const uploads = new Map();

  function beginUpload(client, payload = {}) {
    if (client.user.role !== 'ADMIN') {
      const err = new Error('ADMIN role is required');
      err.code = 'FORBIDDEN';
      throw err;
    }

    const fileSize = Number(payload.fileSize ?? 0);
    if (!Number.isFinite(fileSize) || fileSize < 0) {
      const err = new Error('Invalid fileSize');
      err.code = 'INVALID_PAYLOAD';
      throw err;
    }
    if (fileSize > MAX_FILE_BYTES) {
      const err = new Error('File exceeds 5 MB limit');
      err.code = 'LIMIT_EXCEEDED';
      throw err;
    }

    const conflictMode = payload.conflictMode === 'overwrite' ? 'overwrite' : 'skip';
    const jobId = randomUUID();

    uploads.set(jobId, {
      clientId: client.id,
      chunks: [],
      expectedSeq: 0,
      receivedBytes: 0,
      conflictMode
    });

    return { jobId };
  }

  function addChunk(client, payload = {}) {
    if (client.user.role !== 'ADMIN') {
      const err = new Error('ADMIN role is required');
      err.code = 'FORBIDDEN';
      throw err;
    }

    const { jobId, seq, data, eof } = payload;
    const upload = uploads.get(jobId);
    if (!upload || upload.clientId !== client.id) {
      const err = new Error('Import job not found');
      err.code = 'NOT_FOUND';
      throw err;
    }

    if (!Number.isInteger(seq) || seq !== upload.expectedSeq) {
      uploads.delete(jobId);
      const err = new Error(`Expected chunk seq ${upload.expectedSeq}, got ${seq}`);
      err.code = 'OUT_OF_ORDER';
      throw err;
    }

    const text = typeof data === 'string' ? data : '';
    const chunkBytes = Buffer.byteLength(text, 'utf8');
    if (upload.receivedBytes + chunkBytes > MAX_FILE_BYTES) {
      uploads.delete(jobId);
      const err = new Error('File exceeds 5 MB limit');
      err.code = 'LIMIT_EXCEEDED';
      throw err;
    }

    upload.chunks.push(text);
    upload.receivedBytes += chunkBytes;
    upload.expectedSeq += 1;

    const result = {
      jobId,
      seq,
      receivedBytes: upload.receivedBytes
    };

    if (eof === true) {
      uploads.delete(jobId);
      const csvText = upload.chunks.join('');
      startWorker(client, jobId, csvText, upload.conflictMode);
    }

    return result;
  }

  function startWorker(client, jobId, csvText, conflictMode) {
    let finished = false;
    const worker = new Worker(new URL('./csvImportWorker.js', import.meta.url), {
      workerData: {
        jobId,
        csvText,
        conflictMode,
        javaApiUrl,
        token: client.token
      }
    });

    worker.on('message', (msg) => {
      if (msg.type === 'progress') {
        client.send({
          type: 'csv.import.progress',
          payload: {
            jobId,
            processed: msg.processed,
            total: msg.total
          }
        });
      } else if (msg.type === 'done') {
        finished = true;
        client.send({
          type: 'csv.import.done',
          payload: {
            jobId,
            summary: msg.summary,
            conflicts: msg.conflicts,
            errors: msg.errors
          }
        });
      } else if (msg.type === 'error') {
        finished = true;
        client.send({
          type: 'error',
          requestId: null,
          payload: {
            code: 'IMPORT_ERROR',
            message: msg.message,
            jobId
          }
        });
      }
    });

    worker.on('error', (err) => {
      if (finished) return;
      finished = true;
      client.send({
        type: 'error',
        requestId: null,
        payload: {
          code: 'IMPORT_ERROR',
          message: err?.message || 'Worker error',
          jobId
        }
      });
    });

    worker.on('exit', (code) => {
      if (!finished && code !== 0) {
        finished = true;
        client.send({
          type: 'error',
          requestId: null,
          payload: {
            code: 'IMPORT_ERROR',
            message: `Import worker exited with code ${code}`,
            jobId
          }
        });
      }
    });
  }

  function cleanupClient(clientId) {
    for (const [jobId, upload] of uploads.entries()) {
      if (upload.clientId === clientId) {
        uploads.delete(jobId);
      }
    }
  }

  return {
    beginUpload,
    addChunk,
    cleanupClient
  };
}
