const DEFAULT_BUFFERED_HIGH_WATER = 64 * 1024;
const DEFAULT_CHUNK_SIZE = 16 * 1024;
const DEFAULT_WINDOW_SIZE = 4;

async function computeSha256Hex(text) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const data = new TextEncoder().encode(text);
  const digest = await subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function readChunkText(file, start, end) {
  if (typeof file === 'string') {
    return file.slice(start, end);
  }
  if (file instanceof Uint8Array) {
    return new TextDecoder('utf-8').decode(file.subarray(start, end));
  }
  // Browser File / Blob
  const slice = file.slice(start, end);
  if (typeof slice.text === 'function') {
    return slice.text();
  }
  const buf = await slice.arrayBuffer();
  return new TextDecoder('utf-8').decode(buf);
}

function getFileSize(file) {
  if (typeof file === 'string') return new TextEncoder().encode(file).length;
  if (file instanceof Uint8Array) return file.byteLength;
  return Number(file?.size ?? 0);
}

/**
 * Pure, SSR-safe CSV realtime client API designed to be mixed into
 * Friend's #4 frontend/composables/useRealtime.js without rewriting it.
 *
 * Exposes: startExport, startImport, cancel, onProgress, getImportStatus, handleReconnect, dispose.
 * Never opens or touches WebSocket during SSR (enforced via isClient guard).
 */
export function createCsvRealtimeApi(transport, deps = {}) {
  const isClient = deps.isClient ?? (typeof window !== 'undefined');
  const bufferedHighWaterMark = deps.bufferedHighWaterMark ?? DEFAULT_BUFFERED_HIGH_WATER;

  const progressListeners = new Set();
  const activeExports = new Map(); // jobId -> state
  const activeImports = new Map(); // jobId -> state
  const unsubscribers = [];

  function assertClient() {
    if (!isClient) {
      throw new Error('CSV WebSocket operations cannot run during SSR (client-only)');
    }
  }

  function emitProgress(event) {
    for (const entry of progressListeners) {
      if (!entry.jobId || entry.jobId === event.jobId) {
        try {
          entry.handler(event);
        } catch {
          // isolate UI listener errors
        }
      }
    }
  }

  async function waitForBufferedDrain(isCancelled) {
    if (typeof transport.getBufferedAmount !== 'function') return;
    while (transport.getBufferedAmount() >= bufferedHighWaterMark) {
      if (isCancelled()) throw new Error('Upload cancelled');
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  // Subscribe to server-pushed CSV frames ONLY on client
  if (isClient && transport && typeof transport.on === 'function') {
    unsubscribers.push(
      transport.on('export.chunk', (payload) => {
        const exp = activeExports.get(payload?.jobId);
        if (!exp) return;

        if (payload.seq !== exp.expectedSeq) {
          activeExports.delete(payload.jobId);
          exp.reject(new Error(`Out-of-order export chunk: expected ${exp.expectedSeq}, got ${payload.seq}`));
          return;
        }

        exp.expectedSeq += 1;
        exp.chunks.push(payload.data);
        exp.rowsSent = payload.rowsSent ?? exp.rowsSent;
        exp.bytesReceived += payload.byteLength ?? payload.data.length;

        // Send cumulative ACK immediately after buffering chunk
        transport.sendFrame('export.ack', {
          jobId: payload.jobId,
          ackSeq: payload.seq
        });

        emitProgress({
          kind: 'export',
          jobId: payload.jobId,
          state: 'streaming',
          processed: payload.rowsSent ?? 0,
          total: payload.totalEstimate ?? null,
          bytesReceived: exp.bytesReceived
        });
      })
    );

    unsubscribers.push(
      transport.on('export.done', async (payload) => {
        const exp = activeExports.get(payload?.jobId);
        if (!exp) return;
        activeExports.delete(payload.jobId);

        if (payload.state === 'cancelled') {
          emitProgress({
            kind: 'export',
            jobId: payload.jobId,
            state: 'cancelled',
            processed: payload.totalRows ?? exp.rowsSent,
            total: payload.totalRows ?? null
          });
          exp.resolve({
            jobId: payload.jobId,
            state: 'cancelled',
            csv: null,
            totalRows: payload.totalRows ?? 0,
            totalBytes: payload.totalBytes ?? 0
          });
          return;
        }

        const csv = exp.chunks.join('');
        if (payload.sha256) {
          const actualSha = await computeSha256Hex(csv);
          if (actualSha && actualSha !== payload.sha256) {
            exp.reject(new Error('Exported CSV SHA-256 checksum mismatch'));
            return;
          }
        }

        if (exp.autoDownload && typeof deps.downloadBlob === 'function') {
          deps.downloadBlob({
            fileName: exp.fileName,
            text: csv
          });
        }

        emitProgress({
          kind: 'export',
          jobId: payload.jobId,
          state: 'completed',
          processed: payload.totalRows,
          total: payload.totalRows,
          bytesReceived: payload.totalBytes
        });

        exp.resolve({
          jobId: payload.jobId,
          state: 'completed',
          csv,
          totalRows: payload.totalRows,
          totalBytes: payload.totalBytes,
          sha256: payload.sha256
        });
      })
    );

    unsubscribers.push(
      transport.on('import.ack', (payload) => {
        const imp = activeImports.get(payload?.jobId);
        if (!imp) return;
        if (payload.ackSeq > imp.lastAckedSeq) {
          imp.lastAckedSeq = payload.ackSeq;
          imp.onAckUpdated?.();
        }
      })
    );

    unsubscribers.push(
      transport.on('import.progress', async (payload) => {
        const imp = activeImports.get(payload?.jobId);
        if (imp) {
          imp.state = payload.state;
        }

        emitProgress({
          kind: 'import',
          jobId: payload.jobId,
          state: payload.state,
          phase: payload.phase,
          processed: payload.processed ?? null,
          total: payload.total ?? null,
          counts: payload.counts ?? null,
          dryRunReport: payload.dryRunReport ?? null,
          reason: payload.reason ?? null
        });

        if (payload.state === 'awaiting_confirmation' && imp?.onDryRun) {
          imp.onDryRun(payload.dryRunReport, payload.jobId);
        }

        if (payload.state === 'waiting_for_token' && typeof deps.refreshAccessToken === 'function') {
          try {
            const freshToken = await deps.refreshAccessToken();
            if (freshToken) {
              await transport.sendCommand('auth.token.update', { accessToken: freshToken });
            }
          } catch (err) {
            emitProgress({
              kind: 'import',
              jobId: payload.jobId,
              state: 'waiting_for_token',
              error: err?.message || 'Failed to refresh access token'
            });
          }
        }
      })
    );

    unsubscribers.push(
      transport.on('import.done', async (payload) => {
        const imp = activeImports.get(payload?.jobId);
        activeImports.delete(payload?.jobId);

        emitProgress({
          kind: 'import',
          jobId: payload.jobId,
          state: payload.state,
          summary: payload.summary ?? null,
          conflicts: payload.conflicts ?? [],
          errors: payload.errors ?? [],
          error: payload.error ?? null
        });

        const wroteCount = (payload.summary?.created ?? 0) + (payload.summary?.updated ?? 0);
        if (wroteCount > 0 && typeof deps.onStudentsChanged === 'function') {
          try {
            await deps.onStudentsChanged(payload);
          } catch {
            // do not fail job completion on cache refresh error
          }
        }

        if (imp) {
          if (payload.state === 'failed') {
            const err = new Error(payload.error?.message || 'Import failed');
            err.code = payload.error?.code || 'INTERNAL_ERROR';
            imp.reject(err);
          } else {
            imp.resolve(payload);
          }
        }
      })
    );

    unsubscribers.push(
      transport.on('error', (payload) => {
        if (!payload?.jobId) return;

        const exp = activeExports.get(payload.jobId);
        if (exp) {
          activeExports.delete(payload.jobId);
          const err = new Error(payload.message || 'Export error');
          err.code = payload.code;
          exp.reject(err);
          return;
        }

        const imp = activeImports.get(payload.jobId);
        if (imp && imp.state === 'uploading') {
          activeImports.delete(payload.jobId);
          imp.aborted = true;
          imp.onAckUpdated?.();
          const err = new Error(payload.message || 'Import error');
          err.code = payload.code;
          imp.reject(err);
        }
      })
    );
  }

  /**
   * Starts a streaming CSV export over WebSocket.
   */
  async function startExport(options = {}) {
    assertClient();

    const {
      filters = {},
      delimiter = ',',
      includeBom = true,
      autoDownload = true,
      fileName = 'students.csv',
      onProgress: localProgress
    } = options;

    const started = await transport.sendCommand('export.start', {
      filters,
      delimiter,
      includeBom
    });

    const jobId = started.jobId;
    let unsubLocal = null;
    if (typeof localProgress === 'function') {
      unsubLocal = onProgress(jobId, localProgress);
    }

    let resolveFn;
    let rejectFn;
    const promise = new Promise((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    }).finally(() => {
      unsubLocal?.();
    });

    activeExports.set(jobId, {
      jobId,
      expectedSeq: 0,
      chunks: [],
      rowsSent: 0,
      bytesReceived: 0,
      autoDownload,
      fileName,
      resolve: resolveFn,
      reject: rejectFn
    });

    return {
      jobId,
      promise,
      cancel: () => cancel(jobId)
    };
  }

  /**
   * Starts a 2-phase chunked CSV import over WebSocket (upload with ACK window ->
   * dry-run preview -> explicit commit(policy) or abort()).
   */
  async function startImport(options = {}) {
    assertClient();

    const {
      file,
      fileName = file?.name || 'students.csv',
      delimiter = 'auto',
      onProgress: localProgress,
      onDryRun
    } = options;

    if (!file) {
      throw new Error('startImport requires a file');
    }

    const fileSize = getFileSize(file);
    const started = await transport.sendCommand('import.begin', {
      fileName,
      fileSize,
      delimiter
    });

    const jobId = started.jobId;
    const chunkSize = started.chunkSize || DEFAULT_CHUNK_SIZE;
    const windowSize = started.windowSize || DEFAULT_WINDOW_SIZE;

    let unsubLocal = null;
    if (typeof localProgress === 'function') {
      unsubLocal = onProgress(jobId, localProgress);
    }

    let resolveFn;
    let rejectFn;
    const promise = new Promise((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    }).finally(() => {
      unsubLocal?.();
    });

    const impState = {
      jobId,
      state: 'uploading',
      lastAckedSeq: -1,
      aborted: false,
      onDryRun,
      onAckUpdated: null,
      resolve: resolveFn,
      reject: rejectFn
    };
    activeImports.set(jobId, impState);

    // Slice and stream file chunks in the background with sliding ACK window + bufferedAmount backpressure
    const uploadPromise = (async () => {
      const isStringFile = typeof file === 'string';
      const totalLen = isStringFile ? file.length : fileSize;
      // Keep UTF-8 slices safely below chunkSize bytes (conservatively 1/2 for Cyrillic strings)
      const step = isStringFile ? Math.max(1, Math.floor(chunkSize / 3)) : chunkSize;

      let seq = 0;
      let offset = 0;

      if (totalLen === 0) {
        transport.sendFrame('import.chunk', { jobId, seq: 0, data: '', eof: true });
        return;
      }

      while (offset < totalLen) {
        if (impState.aborted) return;

        // Sliding ACK window wait
        while (seq - 1 - impState.lastAckedSeq >= windowSize) {
          if (impState.aborted) return;
          await new Promise((resolve) => {
            impState.onAckUpdated = resolve;
          });
        }

        await waitForBufferedDrain(() => impState.aborted);
        if (impState.aborted) return;

        const nextOffset = Math.min(offset + step, totalLen);
        const data = await readChunkText(file, offset, nextOffset);
        const eof = nextOffset >= totalLen;

        transport.sendFrame('import.chunk', { jobId, seq, data, eof });
        emitProgress({
          kind: 'import',
          jobId,
          state: 'uploading',
          phase: 'uploading',
          processed: nextOffset,
          total: totalLen
        });

        seq += 1;
        offset = nextOffset;
      }
    })().catch((err) => {
      if (activeImports.has(jobId)) {
        activeImports.delete(jobId);
        rejectFn(err);
      }
    });

    return {
      jobId,
      uploadPromise,
      promise,
      commit(policy) {
        return transport.sendCommand('import.commit', { jobId, policy });
      },
      abort(reason = 'abort_after_dry_run') {
        impState.aborted = true;
        impState.onAckUpdated?.();
        return transport.sendCommand('import.cancel', { jobId, reason });
      },
      cancel(reason = 'Cancelled by user') {
        impState.aborted = true;
        impState.onAckUpdated?.();
        return cancel(jobId, reason);
      }
    };
  }

  /**
   * Cancels an active export or import job by jobId.
   */
  async function cancel(jobId, reason = 'Cancelled by user') {
    assertClient();

    if (activeExports.has(jobId)) {
      return transport.sendCommand('export.cancel', { jobId });
    }
    if (activeImports.has(jobId)) {
      const imp = activeImports.get(jobId);
      imp.aborted = true;
      imp.onAckUpdated?.();
      return transport.sendCommand('import.cancel', { jobId, reason });
    }
    // Fallback: route by jobId prefix if called after reconnect
    const cmd = String(jobId).startsWith('exp-') ? 'export.cancel' : 'import.cancel';
    return transport.sendCommand(cmd, cmd === 'export.cancel' ? { jobId } : { jobId, reason });
  }

  /**
   * Subscribes to export/import progress events.
   * Supports both onProgress(handler) and onProgress(jobId, handler).
   */
  function onProgress(jobIdOrHandler, maybeHandler) {
    const entry =
      typeof jobIdOrHandler === 'function'
        ? { jobId: null, handler: jobIdOrHandler }
        : { jobId: jobIdOrHandler, handler: maybeHandler };

    progressListeners.add(entry);
    return () => {
      progressListeners.delete(entry);
    };
  }

  async function getImportStatus(jobId) {
    assertClient();
    return transport.sendCommand('import.status', { jobId });
  }

  /**
   * Called by #4 useRealtime.js on WebSocket reconnect:
   * - Rejects interrupted ephemeral exports cleanly
   * - Calls import.status for every active background import and resumes seamlessly
   */
  async function handleReconnect() {
    if (!isClient) return;

    for (const [jobId, exp] of activeExports.entries()) {
      activeExports.delete(jobId);
      exp.reject(new Error('WebSocket disconnected during export; please retry'));
    }

    for (const [jobId, imp] of activeImports.entries()) {
      if (imp.state === 'uploading') {
        activeImports.delete(jobId);
        imp.aborted = true;
        imp.onAckUpdated?.();
        imp.reject(new Error('WebSocket disconnected during upload; please retry'));
        continue;
      }

      try {
        const status = await getImportStatus(jobId);
        imp.state = status.state;

        emitProgress({
          kind: 'import',
          jobId,
          state: status.state,
          phase: status.phase,
          summary: status.summary,
          conflicts: status.conflicts,
          errors: status.errors,
          dryRunReport:
            status.state === 'awaiting_confirmation'
              ? { summary: status.summary, conflicts: status.conflicts, errors: status.errors }
              : null
        });

        if (status.state === 'awaiting_confirmation' && imp.onDryRun) {
          imp.onDryRun(
            { summary: status.summary, conflicts: status.conflicts, errors: status.errors },
            jobId
          );
        } else if (
          ['completed', 'completed_with_errors', 'aborted', 'cancelled', 'failed', 'interrupted'].includes(
            status.state
          )
        ) {
          activeImports.delete(jobId);
          if (status.state === 'failed' || status.state === 'interrupted') {
            const err = new Error(status.error?.message || `Import ${status.state}`);
            err.code = status.error?.code || 'INTERRUPTED';
            imp.reject(err);
          } else {
            const wrote = (status.summary?.created ?? 0) + (status.summary?.updated ?? 0);
            if (wrote > 0 && typeof deps.onStudentsChanged === 'function') {
              await deps.onStudentsChanged(status).catch(() => {});
            }
            imp.resolve(status);
          }
        }
      } catch {
        // leave for manual retry/status query if reconnect race occurred
      }
    }
  }

  function dispose() {
    for (const unsub of unsubscribers) {
      if (typeof unsub === 'function') unsub();
    }
    unsubscribers.length = 0;
    progressListeners.clear();
  }

  return {
    startExport,
    startImport,
    cancel,
    onProgress,
    getImportStatus,
    handleReconnect,
    dispose
  };
}