
---

# `docs/CONTRACT.md`

```markdown
# Lab 6 Design & Integration Contract — CSV Export/Import over WebSocket (#6–#10)

- **Repository:** `itmo-web-lab6-student-manager`
- **Owner of #1–#5 (Infra, WS Core, Java Events/Audit, Nuxt WS Client, `/audit`):** Islam (`12azaiziaislam-code`)
- **Owner of #6–#10 (CSV Export, CSV Import Worker, WS CSV Integration, Nuxt CSV UI, E2E/README):** Afsar
- **Status:** Draft for Partner Approval (Design-before-code)
- **Transport Variant:** WebSocket (pure Node.js built-ins for #6 & #7 — zero new npm dependencies)

> **Legend:** Items marked **`[MUST MATCH #2]`** or **`[MUST MATCH #4]`** or **`[MUST MATCH #1/#3]`** are hard cross-owner boundaries that must be approved before coding #8 and #9.

---

## 1. System Architecture & Sequence Diagrams

### 1.1 High-Level Architecture

```mermaid
flowchart LR
    Browser["Browser (Nuxt 3 Client)"]

    subgraph Docker["Docker Compose Network (lab6_net)"]
        Nginx["Nginx Reverse Proxy (:8081 -> :80)"]
        Nuxt["Nuxt 3 SSR Frontend (:3000)"]
        Java["Java Spring Boot Backend (:8080)"]
        Node["Pure Node.js Realtime Service (:4000)"]
        PG[("PostgreSQL 16 (:5432)")]
        Disk[("Persistent Volume (/data: audit log + job history)")]
    end

    Browser -- "HTTP / SSR Pages" --> Nginx
    Browser -- "HTTP /api/* (REST)" --> Nginx
    Browser -- "WS /ws (Upgrade 101)" --> Nginx

    Nginx -- "/ (SSR & assets)" --> Nuxt
    Nginx -- "/api/*" --> Java
    Nginx -- "/ws (HTTP/1.1 Upgrade)" --> Node

    Nuxt -- "SSR Internal HTTP (/api/*)" --> Java
    Java -- "jOOQ SQL (Single Source of Truth)" --> PG
    Java -- "Internal HTTP/WS Event Push (#3)" --> Node

    Node -- "REST API Only (User JWT + Optional If-Match)" --> Java
    Node -- "Audit Log & Job History" --> Disk
```

**Architectural Invariants (Lab 6 PDF):**
1. PostgreSQL is accessed **exclusively** by Java-backend. Node.js never connects to PostgreSQL.
2. All CSV file transfers (export & import) travel **over WebSocket in chunks** with `seq`, sliding ACK window, and `bufferedAmount` backpressure (no HTTP file upload/download endpoints unless explicitly approved by the instructor).
3. Nginx is the single external entrypoint routing `/`, `/api/*`, and `/ws`.

---

### 1.2 Export Sequence Diagram (#6, #8, #9)

```mermaid
sequenceDiagram
    autonumber
    participant UI as Nuxt 3 Client (useRealtime)
    participant WS as Node.js WS Gateway (#2 + #8)
    participant Exp as Export Pipeline (#6 Streams)
    participant Java as Java Backend (/api/students)

    UI->>WS: export.start {requestId, payload: {filters, delimiter, includeBom}}
    Note over WS: Verify JWT (USER or ADMIN) & concurrency limit
    WS-->>UI: export.started {requestId, payload: {jobId, chunkSize, windowSize, totalEstimate}}

    WS->>Exp: Start Readable -> RFC4180+rowHash Transform -> WS Writable (AbortController)

    loop Paginated Streaming (while hasMore & not aborted)
        Exp->>Java: GET /api/students?limit=100&sortBy=isuId&order=asc&afterIsuId=... (Bearer userToken)
        Java-->>Exp: 200 OK [<=100 students] + X-Total-Count
        Exp->>WS: Transform rows to CSV + rowHash -> slice into <=16 KB UTF-8 chunks

        alt inFlight >= windowSize OR ws.bufferedAmount >= 64 KB
            Note over Exp,WS: Writable pauses -> pipeline applies backpressure -> stops fetching Java!
        end

        WS-->>UI: export.chunk {payload: {jobId, seq, data, byteLength, rowsInChunk, rowsSent, totalEstimate}}
        UI->>WS: export.ack {payload: {jobId, ackSeq}}
        Note over Exp,WS: Window advances -> Writable resumes
    end

    opt User cancels OR WS disconnects
        UI->>WS: export.cancel {requestId, payload: {jobId}}
        WS->>Exp: AbortController.abort() -> destroys pipeline immediately
    end

    Exp->>WS: Stream finished (EOF)
    WS-->>UI: export.done {payload: {jobId, totalRows, totalBytes, sha256, delimiter}}
    Note over UI: Assemble chunks in seq order -> verify sha256 -> Blob download (client-only)
```

---

### 1.3 Import Sequence Diagram (#7, #8, #9)

```mermaid
sequenceDiagram
    autonumber
    participant UI as Nuxt 3 Client (ADMIN only)
    participant WS as Node.js WS Gateway (#2 + #8)
    participant Mgr as Import Job Manager (#7)
    participant W as worker_threads CSV Worker (#7)
    participant Java as Java Backend (/api/students)

    UI->>WS: import.begin {requestId, payload: {fileName, fileSize, encoding, delimiter}}
    Note over WS: Verify JWT (ADMIN ONLY!), fileSize <= 5 MB, worker slot available
    WS->>Mgr: Create job (state: uploading)
    WS-->>UI: import.started {requestId, payload: {jobId, chunkSize, windowSize, maxRows}}

    loop Client File.slice Upload with ACK Window & bufferedAmount
        Note over UI: Pause if inFlight >= windowSize OR ws.bufferedAmount >= 64 KB
        UI->>WS: import.chunk {payload: {jobId, seq, data, eof}}
        WS->>Mgr: Validate seq order & cumulative byte/row limits -> write to temp job buffer/file
        WS-->>UI: import.ack {payload: {jobId, ackSeq, receivedBytes}}
    end

    Note over Mgr,W: Phase 1 — DRY-RUN (Zero DB Writes)
    Mgr->>W: Spawn/dispatch worker with temp CSV path + userToken + javaBaseUrl
    W->>Java: Paginated GET /api/students (snapshot current state + compute DB rowHashes)
    Java-->>W: Current student records
    W-->>Mgr: Progress updates (validating)
    Mgr-->>UI: import.progress {payload: {jobId, state: "validating", processed, total}}
    W-->>Mgr: Dry-run classification report (zero writes performed)
    Mgr-->>UI: import.progress {payload: {jobId, state: "awaiting_confirmation", dryRunSummary, conflicts, validationErrors}}

    alt Admin chooses ABORT (ONLY allowed here, before any write)
        UI->>WS: import.cancel {requestId, payload: {jobId, reason: "abort_after_dry_run"}}
        WS->>Mgr: State -> aborted, cleanup temp file, 0 writes guaranteed
        WS-->>UI: import.done {payload: {jobId, state: "aborted", committed: 0, summary}}
    else Admin chooses COMMIT with policy ("skip" | "overwrite")
        UI->>WS: import.commit {requestId, payload: {jobId, policy: "skip" | "overwrite"}}
        Mgr->>W: Execute Phase 2 Commit (skipping UNCHANGED & validation_error rows)
        loop For each actionable row (bounded concurrency, e.g., 4)
            W->>Java: POST /api/students OR PUT /api/students/{isuId} (If-Match: rowHash unless overwrite)
            Java-->>W: 201 / 200 / 412 / 409 / 404 / 422 / 401
            opt Access token near expiry or 401
                UI->>WS: auth.token.update {requestId, payload: {accessToken}}
                WS->>Mgr: Forward fresh token to worker
            end
            W-->>Mgr: Batch progress update
            Mgr-->>UI: import.progress {payload: {jobId, state: "running", processed, total, counts}}
        end
        W-->>Mgr: Final report (committed, skipped, overwritten, liveConflicts, errors)
        Mgr-->>UI: import.done {payload: {jobId, state: "completed"|"completed_with_errors", summary, items}}
        Note over UI: Refresh Nuxt caches: refreshNuxtData('students-list') & clearNuxtData('student-<id>')
    end
```

---

## 2. WebSocket Protocol Specification

### 2.1 Envelope Contract `[MUST MATCH #2]` `[MUST MATCH #4]`

Every JSON text frame over `/ws` uses the shared envelope:

```json
{
  "type": "export.start",
  "requestId": "req-uuid-or-monotonic-id",
  "payload": {}
}
```

- **`type`** (`string`, required): Namespaced message type (`export.*`, `import.*`, `auth.*`, `error`).
- **`requestId`** (`string | null`, optional on server-push events, required on client commands): Echoed back on the immediate command response (`export.started`, `import.started`, `error`, etc.) so `useRealtime.js` (`#4`) correlates requests and responses.
- **`payload`** (`object`, required): Message-specific body.
- **Note on `#2` compatibility `[MUST MATCH #2]`:** If `#2` already adds top-level `eventId` and `timestamp` on server messages, CSV events will populate them automatically via `#2`'s `sendEvent()` helper without changing `{type, requestId, payload}` semantics.

### 2.2 Server Hooks & Client Composable Requirements

- **Required from `#2` (Node.js WS Server) `[MUST MATCH #2]`:**
  1. Command dispatcher hook: `registerHandler(type, { roles: ['USER','ADMIN'] | ['ADMIN'], handler(ctx, payload, requestId) })`.
  2. Authenticated socket context `ctx`: `{ socketId, user: { username, role }, accessToken, setAccessToken(t), send(type, payload, requestId), getBufferedAmount(), onClose(cb) }`.
  3. JWT verification accepting **`HS256`, `HS384`, and `HS512`** (explicitly rejecting `none`), because Java `jjwt 0.12.6` signs 64-byte secrets with **`HS512`**.
  4. `maxPayload` >= **`131072` bytes (128 KB)** so 16–32 KB UTF-8 CSV chunks plus JSON escaping never trigger `1009 Message Too Big`.
  5. Rate limiter (if enabled in `#2`) must exempt or budget `export.ack` and `import.chunk` frames (up to ~60 frames/sec per active job).
- **Required from `#4` (Nuxt `useRealtime.js`) `[MUST MATCH #4]`:**
  1. Correlated command sender: `sendCommand(type, payload, { timeoutMs })` returning a `Promise` resolved by matching `requestId`.
  2. Raw fire-and-forget sender for streaming chunks/ACKs: `sendFrame(type, payload)` plus `getBufferedAmount()` and `connectionState` (`connecting` | `connected` | `reconnecting` | `disconnected`).
  3. Event subscription API: `on(type, handler)` / `off(type, handler)` and `onReconnect(handler)`.
  4. Cache invalidation helper (or direct use of `refreshNuxtData('students-list')` and `clearNuxtData('student-<isuId>')` matching `frontend/stores/students.js`).
  5. `auth.token.update` support when `authStore.refresh()` rotates `accessToken` while WS stays open.

---

### 2.3 Complete Message Catalog

#### Export Messages (Allowed: `USER`, `ADMIN`)

| Message `type` | Direction | `requestId` | `payload` fields | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `export.start` | Client → Server | Required | `{ filters?: StudentFilters, delimiter?: "," \| ";", includeBom?: boolean }` | Default `delimiter: ","`, `includeBom: true`. Server replies with `export.started` or `error`. |
| `export.started` | Server → Client | Echoed | `{ jobId, chunkSize, windowSize, totalEstimate, delimiter, includeBom }` | Confirms job creation and negotiated flow-control parameters. |
| `export.chunk` | Server → Client | `null` | `{ jobId, seq, data, byteLength, rowsInChunk, rowsSent, totalEstimate }` | `seq` starts at `0`, strictly sequential. `data` is a UTF-8 CSV string slice (never splits multi-byte code points). |
| `export.ack` | Client → Server | `null` | `{ jobId, ackSeq }` | Cumulative ACK: client has received and buffered all chunks `<= ackSeq`. Releases server ACK window. |
| `export.done` | Server → Client | `null` | `{ jobId, state: "completed" \| "cancelled", totalRows, totalBytes, sha256, delimiter }` | Sent after last chunk is flushed (and optionally ACKed). Client verifies `sha256` and downloads Blob. |
| `export.cancel` | Client → Server | Required | `{ jobId }` | Triggers `AbortController.abort()` on export pipeline; server responds with `export.done` (`state: "cancelled"`). |

#### Import Messages (Allowed: `ADMIN` ONLY)

| Message `type` | Direction | `requestId` | `payload` fields | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `import.begin` | Client → Server | Required | `{ fileName, fileSize, totalChunks?, delimiter?: "auto" \| "," \| ";", encoding?: "utf-8" }` | Validates ADMIN role, `fileSize <= 5 MB`, concurrency slot. Replies `import.started` or `error`. |
| `import.started` | Server → Client | Echoed | `{ jobId, chunkSize, windowSize, maxFileBytes, maxRows }` | Client begins slicing file and sending `import.chunk`. |
| `import.chunk` | Client → Server | `null` | `{ jobId, seq, data, eof }` | `seq` starts at `0`. Client obeys `inFlight < windowSize` and `ws.bufferedAmount < 64 KB`. `eof: true` marks final chunk. |
| `import.ack` | Server → Client | `null` | `{ jobId, ackSeq, receivedBytes }` | Cumulative chunk ACK advancing client upload window. |
| `import.progress` | Server → Client | `null` | `{ jobId, state, phase: "uploading" \| "dry_run" \| "commit", processed, total, counts?, dryRunReport? }` | Emitted every ~50 rows or 250 ms; when `state === "awaiting_confirmation"`, carries full `dryRunReport` (summary + conflicts + validation errors). |
| `import.commit` | Client → Server | Required | `{ jobId, policy: "skip" \| "overwrite", expectedDryRunHash? }` | Transitions job from `awaiting_confirmation` → `running`. Replies `import.committed` (or `import.progress` with echoed `requestId`). `abort` is **no longer available** after this point. |
| `import.done` | Server → Client | `null` | `{ jobId, state: "completed" \| "completed_with_errors" \| "aborted" \| "cancelled" \| "failed", summary, conflicts, errors }` | Terminal import summary. Triggers Nuxt cache refresh if `summary.created + summary.updated > 0`. |
| `import.status` | Client → Server | Required | `{ jobId }` | Queries current state, progress, and (if ready) dry-run or final report. Used on WS reconnect! Replies `import.status.result` (or `import.progress`/`import.done` with echoed `requestId`). |
| `import.cancel` | Client → Server | Required | `{ jobId, reason?: string }` | Before `import.commit` (`uploading`/`validating`/`awaiting_confirmation`): transitions to **`aborted`** (**0 DB writes**). During `running`: stops remaining unwritten rows (`state: "cancelled"`), reporting already committed rows transparently. |

#### Token Update & Error Messages `[MUST MATCH #2]` `[MUST MATCH #4]`

| Message `type` | Direction | `requestId` | `payload` fields | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `auth.token.update` | Client → Server | Required | `{ accessToken }` | Updates the socket's & active worker's JWT after client calls `authStore.refresh()`. Server verifies signature, expiry, `type === "access"`, and **same `sub` (username)** as original session; updates role if changed. Replies `auth.token.updated` or `error`. |
| `error` | Server → Client | Echoed or `null` | `{ code, message, jobId?, details?, retryable? }` | Standard error frame matching `#2`. |

### 2.4 Standard Error Codes `[MUST MATCH #2]`

| Error `code` | Meaning | Retryable |
| :--- | :--- | :---: |
| `UNAUTHORIZED` | Missing/invalid JWT signature or malformed token | No (re-login) |
| `TOKEN_EXPIRED` | Access token expired during session/job | Yes (after `auth.token.update`) |
| `FORBIDDEN` | Authenticated user lacks required role (e.g., `USER` calling `import.*`) or does not own `jobId` | No |
| `INVALID_PAYLOAD` | Missing/malformed fields, bad delimiter, invalid policy | No |
| `INVALID_STATE` | e.g., `import.commit` called before `awaiting_confirmation`, or `import.chunk` after `eof` | No |
| `NOT_FOUND` | Unknown `jobId` | No |
| `JOB_BUSY` | Concurrency limit reached (another import running or per-socket export limit hit) | Yes (later) |
| `LIMIT_EXCEEDED` | File > 5 MB, rows > 10,000, or chunk > `chunkSize` | No |
| `OUT_OF_ORDER_CHUNK` | Received `seq !== expectedSeq` | No (restart upload) |
| `BACKPRESSURE_TIMEOUT` | Client failed to ACK export chunks within 30s (or server upload timed out) | Yes |
| `CONFLICT_PRECONDITION_FAILED` | Atomic `If-Match` failed (`412`) during commit (reported per row, not fatal to whole job unless fatal policy) | No |
| `UPSTREAM_UNAVAILABLE` | Java backend unreachable or returned `5xx` after bounded retries | Yes |
| `INTERNAL_ERROR` | Unexpected worker crash or I/O failure | Maybe |

---

## 3. Job Lifecycle, Ownership, Reconnect & Persistence

### 3.1 Job State Machine

```mermaid
stateDiagram-v2
    [*] --> queued : export.start / import.begin

    state "Export States" as Exp {
        streaming --> completed : all chunks sent & ACKed
        streaming --> cancelled : export.cancel / WS disconnect
        streaming --> failed : Java error / ACK timeout
    }

    state "Import States" as Imp {
        uploading --> validating : final chunk (eof=true)
        uploading --> aborted : import.cancel / WS disconnect (0 writes)
        uploading --> failed : size limit / bad seq / timeout

        validating --> awaiting_confirmation : dry-run done (0 writes)
        validating --> aborted : import.cancel (0 writes)
        validating --> failed : worker crash / Java unreachable

        awaiting_confirmation --> aborted : import.cancel / TTL expiry 10m (0 writes)
        awaiting_confirmation --> running : import.commit (skip | overwrite)

        running --> completed : all rows ok or skipped cleanly
        running --> completed_with_errors : partial row errors/conflicts
        running --> cancelled : import.cancel (partial writes kept)
        running --> failed : fatal auth/upstream/worker error
    }

    queued --> streaming : export slot acquired
    queued --> uploading : import slot acquired
```

### 3.2 Ownership & Access Rules
- Every job records `ownerUsername` (from verified JWT `sub`) and `ownerRole`.
- Only the **job owner** can send `export.ack`, `export.cancel`, `import.chunk`, `import.commit`, `import.cancel`, or `import.status` for that `jobId`. Any other user (even another `ADMIN`) receives `FORBIDDEN` for mutating commands. *(Optional read-only `import.status` for other ADMINs is not needed for MVP; keep strict owner-only to simplify security.)*

### 3.3 Reconnect Behaviour `[MUST MATCH #4]`
- **During Export (`streaming`):** Export chunks are ephemeral to the live socket. If WS disconnects, server aborts the `AbortController` immediately (no wasted Java fetches or RAM). Client shows "Connection lost — export cancelled; please retry."
- **During Import Upload (`uploading`):** If WS disconnects before `eof: true`, the incomplete temp upload is discarded after a short grace period (e.g., 15s) and transitions to `aborted` (0 DB writes).
- **During Import Dry-Run (`validating`), `awaiting_confirmation`, or Commit (`running`):**
  - The job is **decoupled from the single socket instance**! It continues running in the `worker_threads` worker even if the browser temporarily drops WS for a few seconds.
  - On WS reconnect (`#4`), the client stores active `jobId` in memory/sessionStorage and immediately sends `import.status { jobId }`.
  - Server re-binds the reconnected socket (same `ownerUsername`) to receive subsequent `import.progress` and `import.done` events, and immediately returns the latest snapshot (including `dryRunReport` if `awaiting_confirmation`, or final report if already finished while offline).
  - Unconfirmed `awaiting_confirmation` jobs auto-expire to `aborted` after **10 minutes** and clean up temp files.

### 3.4 Persistence Across Node.js Restart
- **What persists:** Completed/terminal job metadata summaries (excluding raw CSV payloads and tokens) are appended to `/data/csv-jobs.ndjson` (on the same Docker persistent volume as `#3`'s audit log), plus `#3` persists student mutations in the audit log.
- **What happens to in-flight jobs on crash/restart:** Any job recorded as `uploading`, `validating`, `awaiting_confirmation`, or `running` when Node.js starts up is marked `failed` (`reason: "Service restarted during execution"`), and orphaned temp files in `/data/tmp` are swept on startup.
- **Decision — Ephemeral In-Flight + Persisted Summary vs Full Crash-Resumable Checkpointing:**
  - *Alternative A (Winner):* Persist terminal job summaries on disk; mark interrupted in-flight jobs as `failed` and clean temp files on startup. Simple, zero risk of replaying half-written non-idempotent rows with expired JWTs, satisfies Lab 6 persistence requirements cleanly.
  - *Alternative B:* Full WAL/row-level checkpointing to resume mid-import after restart. Requires storing user JWTs on disk (security risk!) and complex reconciliation against concurrent edits—high complexity for no Lab 6 requirement.

---

## 4. Authorization (Mirroring Java SecurityConfig)

Java's `SecurityConfig.java` defines:
- `GET /api/students`, `GET /api/students/**`, `POST /api/students/search` → `hasAnyRole("USER", "ADMIN")`
- `POST /api/students`, `PUT /api/students/**`, `PATCH /api/students/**`, `DELETE /api/students/**` → `hasRole("ADMIN")`

Node.js mirrors this **strictly on the server** (never trusting UI hiding alone):

| Capability | Allowed Roles | Server Enforcement (Node.js) | Downstream Enforcement (Java) |
| :--- | :--- | :--- | :--- |
| `export.*` | `USER`, `ADMIN` | Verified JWT (`type === "access"`), role in `['USER', 'ADMIN']` | Forwards user's `Authorization: Bearer <accessToken>` to `GET /api/students` |
| `import.*` | `ADMIN` only | Verified JWT, role === `'ADMIN'`; rejects `USER` with `FORBIDDEN` **before** accepting file chunks or spawning a worker | Forwards ADMIN's `Bearer` token to `POST`/`PUT /api/students` (defense in depth) |
| `auth.token.update` | Any authenticated | Verifies new token (`HS256`/`HS384`/`HS512`), `type === "access"`, `sub === currentUser` | Used for subsequent Java calls |

---

## 5. CSV Format Specification (RFC 4180 + Lab 6 Hardening)

### 5.1 Encoding & Delimiters
- **Encoding:** UTF-8.
  - **Export:** Prepends UTF-8 BOM (`\uFEFF`, bytes `EF BB BF`) by default (`includeBom: true`) so Microsoft Excel on Windows displays Cyrillic student names (`Иван`, `Мария`) without mojibake.
  - **Import:** Strips leading UTF-8 BOM (`\uFEFF`) from the first chunk before parsing headers; uses `StringDecoder('utf8')` / `TextDecoder('utf-8', { stream: true })` so multi-byte Cyrillic characters split across chunk boundaries (e.g., `Я` = `D0` | `AF`) are never corrupted.
- **Delimiters:**
  - **Export:** Default `,` (RFC 4180 standard); optional `;` via `export.start` payload for Russian/European Excel users.
  - **Import:** Auto-detects `,` vs `;` from the first header line (counting occurrences outside quotes; defaults to `,` if ambiguous) unless explicitly overridden.
- **Line Endings:** Export emits `\r\n` (RFC 4180); import accepts both `\r\n` and `\n` (and preserves internal `\n` inside quoted multiline fields).

### 5.2 Columns & Validation Rules (Java DTO + Frontend UI Parity)

Exact canonical column header order:
`isuId,fullName,group,dormitoryNumber,room,accommodationPeriod,isInternational,notes,rowHash`

*(On import: column order may vary by header name; `rowHash` is optional for hand-authored CSVs; unknown extra columns are rejected with a clear header error.)*

| Column | Required | Normalization & Validation Rules (matches `StudentRequestDto` + `StudentModal.vue`) |
| :--- | :---: | :--- |
| `isuId` | Yes | Trimmed string, exact 6 digits: `^\d{6}$` |
| `fullName` | Yes | Trimmed, 1..50 chars, `^[A-Za-zА-Яа-яЁё\s-]+$` |
| `group` | Yes | Trimmed, uppercased, `^[A-Z]\d{4}$` (e.g., `P3278`) |
| `dormitoryNumber` | Yes | Strict base-10 integer `1..99` (rejects floats/trailing text) |
| `room` | Yes | Strict base-10 integer `1..9999` |
| `accommodationPeriod` | Yes | Strict `YYYY-MM-DD`, real calendar date (e.g., reject `2025-02-30`), range `2020-01-01` .. `2035-12-31` |
| `isInternational` | No | Case-insensitive `true`/`false` (empty → `false`); exported as `true`/`false` |
| `notes` | No | Max 150 chars, multiline `\n` allowed (`\r\n` normalized to `\n`), trimmed empty → `null` |
| `rowHash` | No | Optional 64-char lowercase hex SHA-256 baseline fingerprint emitted on export |

### 5.3 RFC 4180 Quoting & Multiline Fields
- **Export:** Any field containing the active delimiter (`,` or `;`), `"`, `\r`, or `\n` is enclosed in `"..."`, and internal `"` is doubled (`""`).
- **Import:** Uses a **streaming character-by-character state-machine parser** (`START_FIELD`, `UNQUOTED`, `QUOTED`, `AFTER_QUOTE`) inside `worker_threads`—never `.split('\n')`—so quoted multiline `notes` and embedded commas/quotes parse accurately across chunk boundaries. Unclosed quotes at EOF fail cleanly as a parse error with row number.

### 5.4 Spreadsheet Formula Injection (`=`, `+`, `-`, `@`, `\t`, `\r`)
- **Risk:** If `notes` (or `fullName`) starts with `=`, `+`, `-`, `@`, `\t`, or `\r`, Excel/LibreOffice may execute it as a formula (CSV Injection). Note that `fullName` validation already prevents `=`, `+`, `@`, but `notes` is free text up to 150 chars.
- **Decision — Formula Injection Mitigation:**
  - *Alternative A (Winner):* On **export**, guard any cell whose trimmed value starts with `=`, `+`, `-`, `@` (or leading `\t`/`\r`) by prefixing a single quote `'` **only when formula-safe export is enabled** (or always prefix `'` on export AND document clearly that `rowHash` is computed from the **raw DB value before formula-prefixing**; on import, strip a leading `'` ONLY if stripping it reproduces the row's `rowHash`—giving **both** Excel safety AND lossless round-trip!). Wait: simpler and 100% deterministic for Lab 6: **Reject** dangerous leading formula characters `=`, `+`, `@` in `notes` on import (or neutralize on export with `'` and keep `rowHash` on unguarded value, while letting import accept either). Let's lock the cleanest rule:
    - **Export:** Prefix cells starting with `=`, `+`, `-`, `@`, `\t`, `\r` with `'` (`safeMode: true` default), while computing `rowHash` from the **true unprefixed DB values**.
    - **Import:** If a cell starts with `'` followed by `=`, `+`, `-`, `@` and `rowHash` is present, compare hash cleanly; reject unescaped formula payloads (`=`, `@`) in `notes` if not safe, or treat stripped literal safely.
  - *Alternative B:* Ignore formula injection entirely. Easy, loses security points during Lab 6 Q14 defense.
  - *Why A wins:* Protects users opening exported CSVs in Excel while keeping `rowHash` accurate and directly answering Lab 6 Q14.

### 5.5 `rowHash` Canonical Specification `[MUST MATCH JAVA IF PRECONDITION ADDED]`
Both Node.js (`node:crypto`) and Java (`MessageDigest.getInstance("SHA-256")`) compute `rowHash` over the **exact same UTF-8 JSON array** of the 8 canonical fields (using JSON array serialization eliminates delimiter-collision ambiguity!):
- Array elements in order: `[isuId, fullName, group, dormitoryNumber, room, accommodationPeriod, isInternational, notes]`
  - `isuId`: string (6 digits)
  - `fullName`: trimmed string
  - `group`: uppercase string
  - `dormitoryNumber`: JSON number (integer)
  - `room`: JSON number (integer)
  - `accommodationPeriod`: ISO string `"YYYY-MM-DD"`
  - `isInternational`: JSON boolean (`true` / `false`)
  - `notes`: string with `\r\n` → `\n` (trimmed) or `""` when `null`/blank
- No extra whitespace after `:` or `,` (compact JSON, identical to `JSON.stringify([...])` in JS and compact Jackson `ObjectMapper.writeValueAsString(...)` in Java with UTF-8 encoding).
- Output: **64-character lowercase hex SHA-256**.

---

## 6. Conflict Taxonomy & Policies

### 6.1 Complete Conflict Classification

| # | Conflict / Outcome Type | Exact Detection Condition | Phase Detected |
| :-: | :--- | :--- | :--- |
| 1 | `VALIDATION_ERROR` | Row fails schema/regex/range/date validation or malformed CSV syntax | Dry-Run |
| 2 | `DUPLICATE_IN_FILE` | Same `isuId` appears more than once in the uploaded CSV (all duplicate occurrences flagged, or 2nd+ flagged — **Decision below**) | Dry-Run |
| 3 | `UNCHANGED` | `isuId` exists in DB AND `computeRowHash(csvRow) === computeRowHash(dbRow)` | Dry-Run |
| 4 | `TO_CREATE` (safe) | `rowHash` absent/empty AND `isuId` does NOT exist in DB | Dry-Run |
| 5 | `TO_UPDATE` (safe) | `rowHash` present AND `isuId` exists in DB AND `csv.rowHash === dbHash` AND `newHash !== dbHash` | Dry-Run |
| 6 | `EXISTING_DIFFERENT` | `rowHash` absent/empty AND `isuId` ALREADY exists in DB with different field values | Dry-Run |
| 7 | `CHANGED_AFTER_EXPORT` | `rowHash` present AND `isuId` exists in DB AND `csv.rowHash !== dbHash` (and `newHash !== dbHash`) — another admin edited it after export! | Dry-Run + Commit (`412`) |
| 8 | `DELETED_AFTER_EXPORT` | `rowHash` present AND `isuId` does NOT exist in DB — another admin deleted it after export! | Dry-Run + Commit (`404`) |
| 9 | `RACE_CONFLICT` | Row looked safe in Dry-Run, but between Dry-Run and Commit another admin created/updated/deleted it → Java returns `412` / `409` / `404` | Commit |

### 6.2 Policies: `dry-run`, `skip`, `overwrite`

| Policy | When Allowed | `TO_CREATE` / `TO_UPDATE` | `UNCHANGED` | `EXISTING_DIFFERENT` / `CHANGED_AFTER_EXPORT` | `DELETED_AFTER_EXPORT` | `DUPLICATE_IN_FILE` / `VALIDATION_ERROR` |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`dry-run`** (mandatory Phase 1) | Always before Commit | Counted only (0 writes) | Counted only | Reported with DB vs CSV diff | Reported as deleted | Reported with row # & reason |
| **`abort`** (`import.cancel`) | **ONLY after Dry-Run, BEFORE `import.commit`** | 0 writes | 0 writes | 0 writes | 0 writes | 0 writes |
| **`skip`** | Phase 2 (`import.commit`) | Written (`POST` / `PUT` with `If-Match`) | Skipped (no-op) | Skipped & recorded in report | Skipped & recorded in report | Never written; recorded in report |
| **`overwrite`** | Phase 2 (`import.commit`) | Written (`POST` / `PUT`) | Skipped (no-op) | Force `PUT` (no `If-Match`) — overwrites DB row | Recreated via `POST` | Never written; recorded in report |

*(For `DUPLICATE_IN_FILE`: all occurrences of a duplicated `isuId` inside the same file are flagged as conflicts and NOT written automatically—preventing ambiguous "first-wins vs last-wins" data corruption.)*

---

## 7. System Limits & Flow-Control Parameters

| Parameter | Value | Rationale |
| :--- | :--- | :--- |
| Max CSV file size (import) | **5 MB** (`5 * 1024 * 1024` bytes) | Protects RAM/disk and Nginx/WS stability; easily holds >30,000 rows while bounded |
| Max CSV rows (import) | **10,000 rows** (excluding header) | Prevents runaway Java REST loops & 15-min token exhaustion |
| WS chunk size (`data` payload) | **16 KB** (export) / **16–32 KB** (import) | Safely fits inside `maxPayload = 128 KB` even with JSON escaping overhead |
| Sliding ACK window (`windowSize`) | **4 chunks** in flight | Keeps max unacknowledged buffer <= 64–128 KB while maintaining smooth pipeline throughput |
| `ws.bufferedAmount` high-water mark | **64 KB** (server & client) | Matches Deck 4 Slide 69; pauses writes until socket drains |
| ACK / chunk idle timeout | **30 seconds** | Detects stalled/zombie clients without premature aborts on slow links |
| `awaiting_confirmation` TTL | **10 minutes** | Automatically cleans up abandoned dry-run jobs & temp files |
| Concurrency — Exports | Max **1 active per WS socket**, **4 global** | Prevents one user from starving Java backend |
| Concurrency — Imports | Max **1 active globally** (queue max **2** or reject with `JOB_BUSY`) | Serializes bulk writes to eliminate import-vs-import races and keeps bounded worker pool (`1` worker) |
| Java REST concurrency inside Import Worker | **4 concurrent requests** max | Fast commit without saturating Tomcat/PostgreSQL pool or triggering massive event bursts |

---

## 8. Java Backend Evaluation: Atomic Precondition (`If-Match`) & Keyset Paging

### 8.1 Should We Add Atomic Precondition Check in Java (`If-Match` + `SELECT ... FOR UPDATE` + `@Transactional`)?
**Recommendation: YES (Small, surgical, 100% backward-compatible change).**

- **How it works:**
  - `PUT /api/students/{isuId}` accepts optional HTTP header `If-Match` (a 64-char `rowHash`).
  - If `If-Match` is **absent**: behaves identically to Lab 5 (full backward compatibility for UI & curl tests).
  - If `If-Match` is **present**: inside a single `@Transactional` method in `StudentService`, `StudentJooqRepository` runs `SELECT ... FROM students WHERE isu_id = ? FOR UPDATE`:
    - Missing row → throws `ResourceNotFoundException` (`404 Not Found`).
    - Computes canonical SHA-256 `rowHash` of the locked row; if mismatch → throws `PreconditionFailedException` (`412 Precondition Failed` via `GlobalExceptionHandler`).
    - If match → executes `UPDATE` (with full 8 fields) and commits, releasing the row lock atomically.
- **Cost:** ~40–60 lines across `StudentController`, `StudentService`, `StudentJooqRepository`, `GlobalExceptionHandler`, and a small `StudentHashUtil` class. **Zero DB schema migration** (no new Flyway SQL needed, no new Maven dependencies).
- **Effect on Friend's `#3` (Java Event Delivery & Audit Log):**
  - **Positive #1:** Because `412` and `404` fail *before* the `UPDATE` commits, `#3` will **never emit false audit/WS events** for conflicted rows!
  - **Positive #2:** Because Node.js skips `UNCHANGED` rows during import, `#3` won't be spammed with pointless `UPDATED` events.
  - **Optional Coordination with `#3`:** Node.js can send an optional header `X-Import-Job-Id: <jobId>` on import writes. If Friend supports it in `#3`, `#3` can include `jobId` in the audit metadata (or keep emitting standard events untouched—zero breaking change if `#3` ignores it!).
  - **Bonus Fix:** While touching `StudentJooqRepository.update()`, clarify/document `notes` handling (our `PUT` always sends all 8 fields so existing `notes` are preserved cleanly).

### 8.2 Should We Add Keyset Paging (`afterIsuId`) in Java `GET /api/students`?
**Recommendation: YES (Optional tiny 5-line addition; fallback to `offset` works too).**

- **Why:** Currently `StudentJooqRepository.findAll()` caps `limit` at `100` and pages via `offset`. If an admin inserts or deletes a student while a multi-page export is streaming, `offset` pagination can **skip** or **duplicate** a row across page boundaries.
- **How it works:** Add optional query param `afterIsuId` (only applied when `sortBy=isuId&order=asc`): adds `WHERE isu_id > :afterIsuId` with `offset = 0`, `limit = 100`.
- **Cost:** ~5 lines in `StudentJooqRepository.buildConditions()`. 100% backward-compatible (existing UI does not send `afterIsuId`, so `offset` works identically).
- **Effect on Friend's `#3`:** None (read-only query).

---

## 9. Key Architectural Decisions (Alternative A vs Alternative B)

| # | Key Decision | Alternative A (Selected Winner) | Alternative B (Rejected) | Why Alternative A Wins |
| :-: | :--- | :--- | :--- | :--- |
| **1** | **CSV Data Transport** | Pure WebSocket chunking (`seq` + ACK window + `bufferedAmount`) | Hybrid (WS control + HTTP multipart/stream endpoints) | Strictly matches our WebSocket lab variant, exercises WS flow control/backpressure (Deck 4 Slide 69), avoids extra Nginx HTTP upload config (`client_max_body_size`). |
| **2** | **WS Chunk Encoding** | UTF-8 string chunks inside JSON envelope (splitting only on valid UTF-8 code points / line boundaries) | Base64-encoded binary chunks inside JSON (or raw binary WS frames) | Base64 adds ~33% bandwidth overhead; raw binary frames break the single uniform JSON `{type, requestId, payload}` envelope shared with `#2` and `#4`. |
| **3** | **Stale-Write Conflict Detection** | `rowHash` CSV column + Java atomic `If-Match` + `SELECT ... FOR UPDATE` (`@Transactional`) | Node-only `GET` → compare → `PUT` (no Java change) | Node-only `GET`-then-`PUT` has an unfixable TOCTOU race window where concurrent admin edits are silently overwritten; Java `FOR UPDATE` closes the race with zero DB migration. |
| **4** | **Export Pagination** | Keyset paging (`afterIsuId` + `limit=100`, `sortBy=isuId&order=asc`) with `offset` fallback | Offset paging (`offset=0,100,200...`) only | Offset paging shifts under concurrent inserts/deletes (skipped/duplicate rows); keyset paging on primary key `isu_id` is stable and $O(\log N)$ via PK index. |
| **5** | **Import Commit & `abort`** | Mandatory 2-phase **Dry-Run → Commit** (`abort` allowed ONLY after dry-run, before any write) | Single-phase direct write with "abort = rollback" | Java REST calls are separate transactions and cannot be rolled back once written; 2-phase dry-run guarantees true 0-write `abort` and lets admins inspect conflicts first. |
| **6** | **Worker Thread Responsibility** | Worker handles CPU-bound streaming CSV parse + validation + rowHash + orchestrates bounded Java commit calls, reporting progress via `parentPort` | Worker only parses CSV chunks and sends every row back to Main Thread for validation/HTTP | Keeping the entire job pipeline inside the worker (using Node 20 built-in `fetch`) keeps the Main Thread Event Loop completely idle for WS Ping/Pong & notifications and minimizes `postMessage` serialization overhead. |
| **7** | **Job Persistence Across Restart** | Persist completed job summaries in `/data/csv-jobs.ndjson`; fail interrupted jobs cleanly & sweep `/data/tmp` on restart | Persist active job checkpoints + user JWTs on disk for mid-job resume | Storing JWTs on disk is a security vulnerability and replaying half-committed REST writes risks duplicate side effects; clean failure + persisted history is safe and simple. |
| **8** | **CSV Delimiter & Formula Guard** | Auto-detect `,`/`;` on import; export `,` (opt `;`) + UTF-8 BOM + `'` guard for formula prefixes (`rowHash` on raw values) | Strict comma-only without BOM or formula protection | Russian/Windows Excel breaks UTF-8 without BOM and frequently saves `;`-delimited CSVs; formula guarding directly satisfies Lab 6 Q14 security expectations. |
| **9** | **Token Expiry on Long Jobs** | In-band WS `auth.token.update` message updating socket & worker token without dropping WS | Force WS disconnect/reconnect to refresh token | Prevents dropping active chunked exports or losing live progress streams when the 15-minute JWT access token rotates. |
| **10** | **Import Concurrency** | Single serialized import worker (`maxConcurrentImports = 1`) | Multiple parallel import workers | Prevents two simultaneous imports from racing on the same `isuId`s, bounds memory/CPU, and keeps Java DB load predictable. |

---

## 10. Planned File Tree (Ownership-Separated)

*(Paths inside `realtime-service/` will match the exact folder name Friend creates in `#1`.)*

```text
itmo-web-lab6-student-manager/
├── docs/
│   └── CONTRACT.md                              # This contract (approved by both)
├── backend/                                     # Java backend (small optional PR if agreed)
│   └── src/main/java/ru/itmo/studentmanager/
│       ├── util/StudentHashUtil.java            # Canonical SHA-256 rowHash (matches Node.js)
│       ├── exception/PreconditionFailedException.java
│       ├── exception/GlobalExceptionHandler.java # +412 handler
│       ├── repository/StudentJooqRepository.java # +afterIsuId keyset & findByIsuForUpdate()
│       ├── service/StudentService.java           # +updateStudentWithPrecondition()
│       └── controller/StudentController.java     # +optional If-Match header on PUT
├── realtime-service/                            # Pure Node.js service (folder name per #1)
│   └── src/
│       ├── csv/                                 # Owned by Afsar (#6, #7, #8)
│       │   ├── rowHash.js                       # Canonical SHA-256 rowHash (zero-deps)
│       │   ├── csvFormat.js                     # RFC 4180 serializer + formula guard (#6)
│       │   ├── csvParser.js                     # Streaming RFC 4180 state-machine parser (#7)
│       │   ├── studentValidator.js              # Java DTO + UI parity validator (#7)
│       │   ├── exportStream.js                  # Paginated Readable -> Transform -> ACK Writable (#6)
│       │   ├── importWorker.js                  # worker_threads Dry-Run & Commit worker (#7)
│       │   ├── importManager.js                 # Job state machine, queue, TTL, persistence (#7)
│       │   └── csvWsHandlers.js                 # Registers export.*/import.*/auth.token.update (#8)
│       └── tests/                               # Built-in node:test unit/stream/worker tests
│           ├── csvFormat.test.js
│           ├── csvParser.test.js
│           ├── exportBackpressure.test.js
│           └── importWorker.test.js
├── frontend/
│   ├── composables/
│   │   ├── useRealtime.js                       # Owned by Islam (#4); extended hook in #8
│   │   └── useCsvJobs.js                        # Owned by Afsar (#8): WS chunking, ACK, Blob, cache sync
│   ├── components/
│   │   ├── CsvExportButton.vue                  # Owned by Afsar (#9): USER + ADMIN
│   │   └── CsvImportModal.vue                   # Owned by Afsar (#9): ADMIN only, 2-phase UI + conflict table
│   └── pages/
│       └── index.vue                            # Minimal toolbar hook for Export/Import (#9, coordinated with #4/#5)
├── tests/                                       # Issue #10 E2E fixtures & checklist
│   └── fixtures/
│       ├── valid-cyrillic-multiline.csv
│       ├── conflicts-stale-deleted-dup.csv
│       ├── invalid-rows.csv
│       └── large-2000-rows.csv
└── README.md                                    # Issue #10 final documentation
```

---

## 11. Test Plan (#6–#10)

### 11.1 Automated Pure Node.js Tests (`node --test`, zero external libs)
1. **CSV Format & Round-Trip (`#6`):** Cyrillic UTF-8 + BOM, commas, semicolons, embedded `""`, multiline `notes`, `null` notes, formula-prefix guarding, deterministic `rowHash` matching Java test vectors.
2. **Stream Backpressure (`#6`):** Mock paginated Java source (500+ students) piped to a slow mock WS sink (`windowSize = 4`, delayed ACKs, high `bufferedAmount`) — assert upstream fetches pause when window is full, resume on ACK, cancel immediately on `AbortSignal`, and peak RSS stays bounded.
3. **CSV Streaming Parser (`#7`):** Feed CSV byte-by-byte / tiny 7-byte chunks splitting Cyrillic `Я` (`D0` | `AF`), splitting `\r\n`, multiline quoted `notes`, BOM stripping, `;` delimiter auto-detection, unclosed quote error reporting.
4. **Validation & Conflict Engine (`#7`):** Unit-test every rule (bad 5-digit `isuId`, invalid Cyrillic/symbol `fullName`, lowercase `group`, out-of-range `room`/`dormitory`, fake date `2025-02-30`, date outside `2020..2035`, >150 char `notes`) and all 9 conflict/outcome classifications (`UNCHANGED`, `TO_CREATE`, `TO_UPDATE`, `DUPLICATE_IN_FILE`, `EXISTING_DIFFERENT`, `CHANGED_AFTER_EXPORT`, `DELETED_AFTER_EXPORT`, `RACE_CONFLICT`, `VALIDATION_ERROR`).
5. **Worker Responsiveness (`#7`):** Run 2,000-row CSV dry-run in `worker_threads` while measuring Main Thread `monitorEventLoopDelay` (Deck 3 Slide 66) — assert p99 delay stays low (<50 ms) and concurrent WS Ping/Pong responds without stalling.

### 11.2 Integration & E2E Scenarios (`#8`, `#9`, `#10` on `docker compose up --build` through Nginx)
1. **RBAC:** `USER` successfully exports CSV over WS; `USER` sending `import.begin` over WS receives `FORBIDDEN` and UI hides Import button; `ADMIN` executes both.
2. **Export → Edit → Re-Import Round-Trip:** Export seeded + Cyrillic/multiline students → confirm Excel-safe UTF-8 BOM → modify 1 row, leave 1 unchanged, add 1 new row → dry-run shows exact counts (`1 to_create, 1 unchanged, 1 to_update`) → commit → verify DB & Nuxt cache auto-refresh without reload.
3. **State Conflicts (All 3 Post-Export Cases + Race):**
   - Export CSV → second `ADMIN` edits student A (`room` changed) and deletes student B → first `ADMIN` imports CSV:
     - Dry-run flags A as `CHANGED_AFTER_EXPORT` and B as `DELETED_AFTER_EXPORT`.
     - Click **`Abort`** → verify 0 DB writes and 0 new audit entries.
     - Re-run with **`skip`** → A & B untouched, valid rows written.
     - Re-run with **`overwrite`** → A overwritten, B recreated.
     - **Live Race Test:** During `awaiting_confirmation`, second `ADMIN` edits student C → first `ADMIN` commits with `skip` → Java atomic `If-Match` returns `412` → C is NOT silently overwritten and appears as `RACE_CONFLICT` in final report.
4. **Reconnect & Cancel:** Disconnect WS mid-export (verifies server aborts cleanly); disconnect WS during `running` import and reconnect → `import.status` re-attaches and shows final report; cancel mid-commit → stops remaining rows and reports exact committed count.
5. **Token Renewal:** Trigger `auth.token.update` on active WS before expiry → subsequent Java API calls succeed with refreshed token.
6. **Lab 5 Regression & Lab 6 Full Check:** Verify SSR (`/`, `/students/[id]`, `/profile`), middleware redirects, 404 page, search/filter/sort/pagination, ADMIN-only real-time notifications, and `/audit` persistence across `docker compose restart`.

---

## 12. Partner Approval Checklist (Islam to Confirm)

- [ ] **#1:** Confirm Node.js service directory name, port, `ESM` (`"type": "module"`), `JAVA_API_INTERNAL_URL`, persistent volume path (`/data`), and Nginx `/ws` proxy timeout (`>= 300s`).
- [ ] **#2:** Confirm WS envelope `{type, requestId, payload}`, `registerHandler` hook signature, `ctx` properties (`user`, `accessToken`, `getBufferedAmount`, `onClose`), `HS256`/`HS384`/`HS512` JWT verification, `maxPayload >= 128 KB`, and rate-limit exemption for `export.ack` / `import.chunk`.
- [ ] **#3 & Java:** Approve small backward-compatible Java PR for `If-Match` + `SELECT ... FOR UPDATE` (`412`) + `afterIsuId` keyset paging (or confirm Islam will implement it), plus optional `X-Import-Job-Id` header awareness and shared `rowHash` test vector.
- [ ] **#4 & #5:** Confirm `useRealtime.js` API (`sendCommand`, `sendFrame`, `getBufferedAmount`, `on`/`off`, `onReconnect`, `connectionState`) and UI placement in `pages/index.vue` / `layouts/default.vue`.
```

---

