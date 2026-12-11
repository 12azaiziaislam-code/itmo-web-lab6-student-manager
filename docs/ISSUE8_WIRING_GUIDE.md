# Issue #8 Wiring Guide (For Islam After Merging #2 & #4)

All CSV WebSocket logic for Issue #8 is implemented as zero-conflict extension modules so nothing in `#2` or `#4` is rewritten. Once `#2` (Node.js WS server) and `#4` (`frontend/composables/useRealtime.js`) are merged, only **two small wiring edits** are needed.

---

## 1. Diff in Friend's `#2` (Node.js WebSocket Server Entry / Router)

**Why:** Registers the CSV handlers (`export.*`, `import.*`, `auth.token.update`), initializes `ImportManager` with persistent `/data` storage, and cleans up gracefully on `SIGTERM`/`SIGINT`.

**Where:** Your WS server entry file (e.g., `realtime-service/src/server.js` or `src/ws/router.js`).

**Steps:**
1. Initialize `ImportManager` on startup:
   - `const importManager = new ImportManager({ javaBaseUrl: process.env.JAVA_API_INTERNAL_URL, storageDir: process.env.DATA_DIR || '/data' });`
   - `await importManager.init();` (marks any unfinished jobs after container restart as `INTERRUPTED` and cleans orphaned `/data/tmp` files).
2. Wire `registerCsvWsHandlers(...)` into your existing WS router:
   - Pass `router: { register(type, handler) { ... } }` where your message dispatcher calls `handler(ctx, msg.payload, msg.requestId)`.
   - Ensure each authenticated socket `ctx` exposes:
     - `socketId` (unique string per WS connection)
     - `user: { username, role }` (from your verified JWT `sub` & `role`)
     - `accessToken` (the raw Bearer JWT string from handshake)
     - `setAccessToken(token)` (updates `ctx.accessToken` on `auth.token.update`)
     - `send(obj)` (serializes with your existing envelope)
     - `getBufferedAmount()` (`() => ws.bufferedAmount`)
     - `onClose(cb)` (`ws.on('close', cb)`)
   - Pass `jwtSecret: process.env.JWT_SECRET` (or your `verifyAccessToken` function supporting `HS256`/`HS384`/`HS512` because Java `jjwt 0.12.6` signs 64-byte secrets with `HS512`).
   - **If your envelope uses different keys** (e.g., `correlationId` instead of `requestId`), pass a 2-method `envelope` adapter `{ send(ctx, type, payload, requestId), sendError(ctx, errObj, requestId) }` — zero edits needed inside `csvWsHandlers.js`.
3. Verify `maxPayload >= 131072` (128 KB) on your WS server and ensure rate-limiting (if any) allows `export.ack` and `import.chunk` streams.
4. On `SIGTERM`/`SIGINT`, call `csvHandlers.dispose()` and `await importManager.shutdown()`.

---

## 2. Diff in Friend's `#4` (`frontend/composables/useRealtime.js`)

**Why:** Exposes `startExport`, `startImport`, `cancel`, `onProgress` directly on `useRealtime()` (required by Issue #8 & #9) and auto-resumes active imports on reconnect without touching WebSocket during SSR.

**Where:** `frontend/composables/useRealtime.js`.

**Steps:**
1. Import `useCsvRealtime` from `~/composables/useCsvRealtime`.
2. Build a thin 5-method `csvTransport` adapter wrapping your existing WS instance:
   - `sendCommand(type, payload)` → sends `{ type, requestId, payload }` and resolves when response with matching `requestId` arrives (or rejects on `type === 'error'` with matching `requestId`).
   - `sendFrame(type, payload)` → sends `{ type, requestId: null, payload }` without waiting for a response (used for `export.ack` and `import.chunk`).
   - `on(type, handler)` → subscribes to incoming messages of `type` (passing `msg.payload`) and returns an `unsubscribe()` function.
   - `getBufferedAmount()` → returns `ws?.bufferedAmount ?? 0`.
   - `isConnected()` → returns `ws?.readyState === WebSocket.OPEN`.
3. Instantiate `const csv = useCsvRealtime(csvTransport);` (safe during SSR — does nothing on server).
4. Inside your WS reconnect `onopen` handler, call `csv.handleReconnect()` so any background import calls `import.status` and re-attaches seamlessly.
5. Return `startExport: csv.startExport`, `startImport: csv.startImport`, `cancel: csv.cancel`, `onProgress: csv.onProgress`, `getImportStatus: csv.getImportStatus` from `useRealtime()`.