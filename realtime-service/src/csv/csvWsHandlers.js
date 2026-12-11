import { createHmac, timingSafeEqual } from 'node:crypto';
import { createExportJob, DEFAULT_EXPORT_LIMITS, ExportError } from './exportStream.js';
import { DEFAULT_IMPORT_LIMITS, ImportError } from './importManager.js';

export const DEFAULT_WS_CSV_LIMITS = Object.freeze({
  maxPayloadBytes: 128 * 1024,
  exportChunkSize: DEFAULT_EXPORT_LIMITS.chunkSize, // 16 KB
  exportWindowSize: DEFAULT_EXPORT_LIMITS.windowSize, // 4
  exportBufferedHighWaterMark: DEFAULT_EXPORT_LIMITS.bufferedHighWaterMark, // 64 KB
  maxImportChunkBytes: 32 * 1024,
  maxActiveExportsPerSocket: 1,
  maxGlobalExports: 4
});

const JWT_ALG_TO_HASH = Object.freeze({
  HS256: 'sha256',
  HS384: 'sha384',
  HS512: 'sha512'
});

function base64UrlDecode(str) {
  const normalized = str.replaceAll('-', '+').replaceAll('_', '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + '='.repeat(padLen), 'base64');
}

/**
 * Pure Node.js JWT access token verifier matching Java jjwt 0.12.6 (HS256/HS384/HS512).
 * Rejects alg=none, invalid signatures, expired tokens, and non-access tokens.
 */
export function verifyJwtAccessToken(token, secret) {
  if (typeof token !== 'string' || !secret) {
    throw new ExportError('UNAUTHORIZED', 'Missing token or JWT secret');
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new ExportError('UNAUTHORIZED', 'Malformed JWT token');
  }

  let header;
  let claims;
  try {
    header = JSON.parse(base64UrlDecode(parts[0]).toString('utf8'));
    claims = JSON.parse(base64UrlDecode(parts[1]).toString('utf8'));
  } catch {
    throw new ExportError('UNAUTHORIZED', 'Malformed JWT payload');
  }

  const hashAlg = JWT_ALG_TO_HASH[header?.alg];
  if (!hashAlg) {
    throw new ExportError('UNAUTHORIZED', `Unsupported JWT algorithm "${header?.alg}"`);
  }

  const expectedSig = createHmac(hashAlg, Buffer.from(secret, 'utf8'))
    .update(`${parts[0]}.${parts[1]}`)
    .digest();
  const actualSig = base64UrlDecode(parts[2]);

  if (expectedSig.length !== actualSig.length || !timingSafeEqual(expectedSig, actualSig)) {
    throw new ExportError('UNAUTHORIZED', 'Invalid JWT signature');
  }

  if (claims?.type !== 'access') {
    throw new ExportError('UNAUTHORIZED', 'Only access tokens are accepted');
  }

  if (!claims?.sub || !claims?.role) {
    throw new ExportError('UNAUTHORIZED', 'JWT missing required claims');
  }

  if (typeof claims.exp !== 'number' || Date.now() >= claims.exp * 1000) {
    throw new ExportError('TOKEN_EXPIRED', 'Access token has expired');
  }

  return {
    username: String(claims.sub),
    role: String(claims.role),
    exp: claims.exp
  };
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Default envelope adapter matching docs/CONTRACT.md ({ type, requestId, payload }).
 * Friend (#2) can override this object if his WS server uses different envelope keys.
 */
export const defaultEnvelopeAdapter = Object.freeze({
  send(ctx, type, payload, requestId = null) {
    ctx.send({ type, requestId, payload });
  },
  sendError(ctx, { code, message, jobId = null, details = null, retryable = false }, requestId = null) {
    ctx.send({
      type: 'error',
      requestId,
      payload: {
        code,
        message,
        ...(jobId ? { jobId } : {}),
        ...(details ? { details } : {}),
        retryable: Boolean(retryable)
      }
    });
  }
});

/**
 * Registers all CSV WebSocket command handlers onto Friend's #2 WS router without
 * rewriting #2's server, auth handshake, or envelope format.
 *
 * Expected router interface (can be wrapped in 5 lines in #2):
 *   router.register(type, handlerFn)  // handlerFn(ctx, payload, requestId)
 *
 * Expected socket ctx interface:
 *   {
 *     socketId: string,
 *     user: { username: string, role: 'USER' | 'ADMIN' },
 *     accessToken: string,
 *     setAccessToken(token: string): void,
 *     send(envelopeObject): void,
 *     getBufferedAmount(): number,
 *     onClose(cb: () => void): void
 *   }
 */
export function registerCsvWsHandlers({
  router,
  javaBaseUrl,
  importManager,
  jwtSecret,
  verifyAccessToken,
  envelope = defaultEnvelopeAdapter,
  limits = {},
  fetchImpl = fetch,
  useKeyset = true
}) {
  if (!router || typeof router.register !== 'function') {
    throw new TypeError('router.register(type, handler) is required');
  }
  if (!importManager) {
    throw new TypeError('importManager is required');
  }

  const cfg = { ...DEFAULT_WS_CSV_LIMITS, ...limits };
  const verifyToken =
    typeof verifyAccessToken === 'function'
      ? verifyAccessToken
      : (tok) => verifyJwtAccessToken(tok, jwtSecret);

  // Active export jobs: jobId -> { job, ownerUsername, socketId }
  const activeExports = new Map();
  // Active import socket bindings: jobId -> { ctx, ownerUsername, uploading: boolean }
  const importSubscriptions = new Map();
  // Track cleanup hooks registered per socketId
  const boundSockets = new Set();

  function ensureSocketCleanup(ctx) {
    if (boundSockets.has(ctx.socketId)) return;
    boundSockets.add(ctx.socketId);

    ctx.onClose(() => {
      boundSockets.delete(ctx.socketId);

      // 1) Immediately abort all active exports owned by this socket
      for (const [jobId, entry] of activeExports.entries()) {
        if (entry.socketId === ctx.socketId) {
          entry.job.cancel('Client WebSocket disconnected');
          activeExports.delete(jobId);
        }
      }

      // 2) For active imports bound to this socket:
      //    - If still uploading: abort & delete temp file immediately (0 DB writes)
      //    - If validating/awaiting_confirmation/running/waiting_for_token: detach socket only
      //      so background worker continues and owner can re-attach via import.status after reconnect!
      for (const [jobId, sub] of importSubscriptions.entries()) {
        if (sub.ctx?.socketId === ctx.socketId) {
          let current = null;
          try {
            current = importManager.getJobStatus({ jobId, ownerUsername: sub.ownerUsername });
          } catch {
            current = null;
          }

          if (current?.state === 'uploading') {
            importSubscriptions.delete(jobId);
            importManager
              .cancelImport({
                jobId,
                ownerUsername: sub.ownerUsername,
                reason: 'Client disconnected during CSV upload'
              })
              .catch(() => {});
          } else {
            sub.ctx = null;
          }
        }
      }
    });
  }

  // Forward ImportManager events to the currently attached owner socket
  const onImportManagerEvent = ({ jobId, event }) => {
    const sub = importSubscriptions.get(jobId);
    if (sub?.ctx) {
      try {
        envelope.send(sub.ctx, event.type, event.payload, null);
      } catch {
        // socket may have closed concurrently; next reconnect can call import.status
      }
    }

    if (event.type === 'import.done') {
      importSubscriptions.delete(jobId);
    }
  };
  importManager.on('job:event', onImportManagerEvent);

  function requireAuthenticated(ctx) {
    if (!ctx?.user?.username || !ctx?.user?.role) {
      throw new ExportError('UNAUTHORIZED', 'Socket is not authenticated');
    }
    if (!['USER', 'ADMIN'].includes(ctx.user.role)) {
      throw new ExportError('FORBIDDEN', 'Unsupported user role');
    }
  }

  function requireAdmin(ctx) {
    requireAuthenticated(ctx);
    if (ctx.user.role !== 'ADMIN') {
      throw new ImportError('FORBIDDEN', 'ADMIN role is required for CSV import');
    }
  }

  function handleError(ctx, err, requestId, jobId = null) {
    if (err instanceof ExportError || err instanceof ImportError) {
      envelope.sendError(
        ctx,
        {
          code: err.code,
          message: err.message,
          jobId: err.jobId || jobId,
          retryable: Boolean(err.retryable)
        },
        requestId
      );
      return;
    }

    envelope.sendError(
      ctx,
      {
        code: 'INTERNAL_ERROR',
        message: err?.message || 'Unexpected server error',
        jobId
      },
      requestId
    );
  }

  // =========================================================================
  // EXPORT HANDLERS (Allowed: USER & ADMIN — mirrors Java GET /api/students)
  // =========================================================================

  router.register('export.start', async (ctx, payload = {}, requestId = null) => {
    try {
      requireAuthenticated(ctx);
      ensureSocketCleanup(ctx);

      if (!isPlainObject(payload)) {
        throw new ExportError('INVALID_PAYLOAD', 'export.start payload must be an object');
      }

      const delimiter = payload.delimiter ?? ',';
      if (delimiter !== ',' && delimiter !== ';') {
        throw new ExportError('INVALID_PAYLOAD', 'delimiter must be "," or ";"');
      }

      const includeBom = payload.includeBom ?? true;
      if (typeof includeBom !== 'boolean') {
        throw new ExportError('INVALID_PAYLOAD', 'includeBom must be a boolean');
      }

      const filters = payload.filters ?? {};
      if (!isPlainObject(filters)) {
        throw new ExportError('INVALID_PAYLOAD', 'filters must be a plain object');
      }

      const socketExports = Array.from(activeExports.values()).filter(
        (e) => e.socketId === ctx.socketId
      ).length;
      if (socketExports >= cfg.maxActiveExportsPerSocket || activeExports.size >= cfg.maxGlobalExports) {
        throw new ExportError('JOB_BUSY', 'An export job is already running');
      }

      const jobId = `exp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      const job = createExportJob({
        javaBaseUrl,
        getAccessToken: () => ctx.accessToken,
        filters,
        delimiter,
        includeBom,
        chunkSize: cfg.exportChunkSize,
        windowSize: cfg.exportWindowSize,
        useAckWindow: true,
        bufferedHighWaterMark: cfg.exportBufferedHighWaterMark,
        useKeyset,
        fetchImpl,
        sink: {
          getBufferedAmount: () => (typeof ctx.getBufferedAmount === 'function' ? ctx.getBufferedAmount() : 0),
          async sendChunk(chunk) {
            envelope.send(ctx, 'export.chunk', { jobId, ...chunk }, null);
          }
        }
      });

      activeExports.set(jobId, {
        job,
        ownerUsername: ctx.user.username,
        socketId: ctx.socketId
      });

      envelope.send(
        ctx,
        'export.started',
        {
          jobId,
          chunkSize: cfg.exportChunkSize,
          windowSize: cfg.exportWindowSize,
          delimiter,
          includeBom
        },
        requestId
      );

      job.promise
        .then((stats) => {
          activeExports.delete(jobId);
          envelope.send(
            ctx,
            'export.done',
            {
              jobId,
              state: 'completed',
              totalRows: stats.totalRows,
              totalBytes: stats.totalBytes,
              totalChunks: stats.totalChunks,
              sha256: stats.sha256,
              delimiter: stats.delimiter,
              dataChangedDuringExport: stats.dataChangedDuringExport
            },
            null
          );
        })
        .catch((err) => {
          activeExports.delete(jobId);
          if (err instanceof ExportError && err.code === 'CANCELLED') {
            try {
              envelope.send(
                ctx,
                'export.done',
                {
                  jobId,
                  state: 'cancelled',
                  totalRows: err.partialStats?.totalRows ?? 0,
                  totalBytes: err.partialStats?.totalBytes ?? 0
                },
                null
              );
            } catch {
              // socket already closed
            }
            return;
          }
          try {
            handleError(ctx, err, null, jobId);
          } catch {
            // socket already closed
          }
        });
    } catch (err) {
      handleError(ctx, err, requestId);
    }
  });

  router.register('export.ack', async (ctx, payload = {}, requestId = null) => {
    try {
      requireAuthenticated(ctx);

      if (!isPlainObject(payload) || typeof payload.jobId !== 'string' || !payload.jobId) {
        throw new ExportError('INVALID_PAYLOAD', 'export.ack requires a non-empty jobId');
      }
      if (!Number.isInteger(payload.ackSeq) || payload.ackSeq < 0) {
        throw new ExportError('INVALID_PAYLOAD', 'export.ack requires a non-negative integer ackSeq');
      }

      const entry = activeExports.get(payload.jobId);
      if (!entry) {
        throw new ExportError('NOT_FOUND', `Export job "${payload.jobId}" not found`);
      }
      if (entry.ownerUsername !== ctx.user.username) {
        throw new ExportError('FORBIDDEN', `You do not own export job "${payload.jobId}"`);
      }

      entry.job.ack(payload.ackSeq);
    } catch (err) {
      handleError(ctx, err, requestId, payload?.jobId);
    }
  });

  router.register('export.cancel', async (ctx, payload = {}, requestId = null) => {
    try {
      requireAuthenticated(ctx);

      if (!isPlainObject(payload) || typeof payload.jobId !== 'string' || !payload.jobId) {
        throw new ExportError('INVALID_PAYLOAD', 'export.cancel requires a non-empty jobId');
      }

      const entry = activeExports.get(payload.jobId);
      if (!entry) {
        throw new ExportError('NOT_FOUND', `Export job "${payload.jobId}" not found`);
      }
      if (entry.ownerUsername !== ctx.user.username) {
        throw new ExportError('FORBIDDEN', `You do not own export job "${payload.jobId}"`);
      }

      entry.job.cancel('Cancelled by client');
      envelope.send(ctx, 'export.cancelled', { jobId: payload.jobId, state: 'cancelling' }, requestId);
    } catch (err) {
      handleError(ctx, err, requestId, payload?.jobId);
    }
  });

  // =========================================================================
  // IMPORT HANDLERS (Allowed: ADMIN ONLY — enforced on EVERY single command!)
  // =========================================================================

  router.register('import.begin', async (ctx, payload = {}, requestId = null) => {
    try {
      requireAdmin(ctx);
      ensureSocketCleanup(ctx);

      if (!isPlainObject(payload)) {
        throw new ImportError('INVALID_PAYLOAD', 'import.begin payload must be an object');
      }
      if (typeof payload.fileName !== 'string' || !payload.fileName.trim() || payload.fileName.length > 255) {
        throw new ImportError('INVALID_PAYLOAD', 'fileName must be a non-empty string (<= 255 chars)');
      }
      if (payload.fileSize !== undefined && payload.fileSize !== null) {
        if (!Number.isInteger(payload.fileSize) || payload.fileSize < 0) {
          throw new ImportError('INVALID_PAYLOAD', 'fileSize must be a non-negative integer');
        }
      }

      const started = await importManager.beginImport({
        ownerUsername: ctx.user.username,
        ownerRole: ctx.user.role,
        accessToken: ctx.accessToken,
        fileName: payload.fileName.trim(),
        fileSize: payload.fileSize,
        delimiter: payload.delimiter ?? 'auto'
      });

      importSubscriptions.set(started.jobId, {
        ctx,
        ownerUsername: ctx.user.username
      });

      envelope.send(
        ctx,
        'import.started',
        {
          ...started,
          chunkSize: Math.min(started.chunkSize, cfg.maxImportChunkBytes),
          maxPayloadBytes: cfg.maxPayloadBytes
        },
        requestId
      );
    } catch (err) {
      handleError(ctx, err, requestId);
    }
  });

  router.register('import.chunk', async (ctx, payload = {}, requestId = null) => {
    try {
      requireAdmin(ctx);
      ensureSocketCleanup(ctx);

      if (!isPlainObject(payload) || typeof payload.jobId !== 'string' || !payload.jobId) {
        throw new ImportError('INVALID_PAYLOAD', 'import.chunk requires a non-empty jobId');
      }
      if (!Number.isInteger(payload.seq) || payload.seq < 0) {
        throw new ImportError('INVALID_PAYLOAD', 'import.chunk requires a non-negative integer seq', {
          jobId: payload.jobId
        });
      }
      if (typeof payload.data !== 'string') {
        throw new ImportError('INVALID_PAYLOAD', 'import.chunk data must be a UTF-8 string', {
          jobId: payload.jobId
        });
      }
      if (payload.eof !== undefined && typeof payload.eof !== 'boolean') {
        throw new ImportError('INVALID_PAYLOAD', 'import.chunk eof must be a boolean', {
          jobId: payload.jobId
        });
      }

      const chunkBytes = Buffer.byteLength(payload.data, 'utf8');
      if (chunkBytes > cfg.maxImportChunkBytes || chunkBytes > cfg.maxPayloadBytes) {
        throw new ImportError(
          'LIMIT_EXCEEDED',
          `Chunk size (${chunkBytes} bytes) exceeds max allowed chunk size (${cfg.maxImportChunkBytes} bytes)`,
          { jobId: payload.jobId }
        );
      }

      // Server flushes write to temp file BEFORE sending import.ack!
      const ack = await importManager.appendChunk({
        jobId: payload.jobId,
        ownerUsername: ctx.user.username,
        seq: payload.seq,
        data: payload.data,
        eof: Boolean(payload.eof)
      });

      envelope.send(ctx, 'import.ack', ack, requestId);
    } catch (err) {
      handleError(ctx, err, requestId, payload?.jobId);
    }
  });

  router.register('import.commit', async (ctx, payload = {}, requestId = null) => {
    try {
      requireAdmin(ctx);
      ensureSocketCleanup(ctx);

      if (!isPlainObject(payload) || typeof payload.jobId !== 'string' || !payload.jobId) {
        throw new ImportError('INVALID_PAYLOAD', 'import.commit requires a non-empty jobId');
      }
      if (payload.policy !== 'skip' && payload.policy !== 'overwrite') {
        throw new ImportError('INVALID_PAYLOAD', 'policy must be "skip" or "overwrite"', {
          jobId: payload.jobId
        });
      }

      // Ensure reconnected owner socket receives subsequent commit events
      importSubscriptions.set(payload.jobId, { ctx, ownerUsername: ctx.user.username });

      const res = await importManager.commitImport({
        jobId: payload.jobId,
        ownerUsername: ctx.user.username,
        policy: payload.policy
      });

      envelope.send(ctx, 'import.committed', res, requestId);
    } catch (err) {
      handleError(ctx, err, requestId, payload?.jobId);
    }
  });

  router.register('import.cancel', async (ctx, payload = {}, requestId = null) => {
    try {
      requireAdmin(ctx);

      if (!isPlainObject(payload) || typeof payload.jobId !== 'string' || !payload.jobId) {
        throw new ImportError('INVALID_PAYLOAD', 'import.cancel requires a non-empty jobId');
      }
      if (payload.reason !== undefined && (typeof payload.reason !== 'string' || payload.reason.length > 200)) {
        throw new ImportError('INVALID_PAYLOAD', 'reason must be a string <= 200 chars', {
          jobId: payload.jobId
        });
      }

      const res = await importManager.cancelImport({
        jobId: payload.jobId,
        ownerUsername: ctx.user.username,
        reason: payload.reason || 'Cancelled by client'
      });

      envelope.send(ctx, 'import.cancelled', res, requestId);
    } catch (err) {
      handleError(ctx, err, requestId, payload?.jobId);
    }
  });

  router.register('import.status', async (ctx, payload = {}, requestId = null) => {
    try {
      requireAdmin(ctx);
      ensureSocketCleanup(ctx);

      if (!isPlainObject(payload) || typeof payload.jobId !== 'string' || !payload.jobId) {
        throw new ImportError('INVALID_PAYLOAD', 'import.status requires a non-empty jobId');
      }

      const status = importManager.getJobStatus({
        jobId: payload.jobId,
        ownerUsername: ctx.user.username
      });

      // Re-bind reconnected owner socket to continue receiving live progress/done events!
      if (!['completed', 'completed_with_errors', 'aborted', 'cancelled', 'failed', 'interrupted'].includes(status.state)) {
        importSubscriptions.set(payload.jobId, {
          ctx,
          ownerUsername: ctx.user.username
        });
      }

      envelope.send(ctx, 'import.status.result', status, requestId);
    } catch (err) {
      handleError(ctx, err, requestId, payload?.jobId);
    }
  });

  // =========================================================================
  // TOKEN UPDATE HANDLER (Resumes WAITING_FOR_TOKEN jobs & refreshes socket)
  // =========================================================================

  router.register('auth.token.update', async (ctx, payload = {}, requestId = null) => {
    try {
      requireAuthenticated(ctx);

      if (!isPlainObject(payload) || typeof payload.accessToken !== 'string' || !payload.accessToken.trim()) {
        throw new ExportError('INVALID_PAYLOAD', 'auth.token.update requires a non-empty accessToken');
      }

      const verified = verifyToken(payload.accessToken.trim());
      if (verified.username !== ctx.user.username) {
        throw new ExportError('FORBIDDEN', 'Updated access token belongs to a different user');
      }

      ctx.setAccessToken(payload.accessToken.trim());
      ctx.user.role = verified.role;

      // Forward refreshed access token to any active import job owned by this user
      const resumedJobs = [];
      for (const [jobId, sub] of importSubscriptions.entries()) {
        if (sub.ownerUsername === ctx.user.username) {
          try {
            importManager.updateToken({
              jobId,
              ownerUsername: ctx.user.username,
              accessToken: payload.accessToken.trim()
            });
            resumedJobs.push(jobId);
          } catch {
            // job may have already finished
          }
        }
      }

      envelope.send(
        ctx,
        'auth.token.updated',
        { username: verified.username, role: verified.role, resumedJobs },
        requestId
      );
    } catch (err) {
      handleError(ctx, err, requestId);
    }
  });

  return {
    dispose() {
      importManager.off('job:event', onImportManagerEvent);
      for (const [, entry] of activeExports.entries()) {
        entry.job.cancel('Server shutting down');
      }
      activeExports.clear();
      importSubscriptions.clear();
    }
  };
}