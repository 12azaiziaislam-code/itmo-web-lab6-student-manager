import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ImportError, ImportManager } from '../csv/importManager.js';
import { formatCsvHeader, formatStudentCsvRow } from '../csv/csvFormat.js';
import { computeRowHash } from '../csv/rowHash.js';

function createMockJavaServer(initialStudents = [], hooks = {}) {
  const db = new Map();
  for (const s of initialStudents) {
    db.set(s.isuId, { ...s });
  }

  const metrics = {
    requests: [],
    inFlight: 0,
    maxInFlight: 0,
    postCountByIsu: new Map(),
    putCountByIsu: new Map()
  };

  let activeToken = hooks.initialToken ?? 'token-v1';

  const server = http.createServer(async (req, res) => {
    metrics.inFlight += 1;
    if (metrics.inFlight > metrics.maxInFlight) metrics.maxInFlight = metrics.inFlight;

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body = rawBody ? JSON.parse(rawBody) : null;

    const url = new URL(req.url, 'http://127.0.0.1');
    const auth = req.headers.authorization || '';
    const corrId = req.headers['x-correlation-id'] || null;
    const ifMatch = req.headers['if-match'] || null;

    metrics.requests.push({
      method: req.method,
      pathname: url.pathname,
      auth,
      corrId,
      ifMatch,
      body
    });

    const finish = (status, payload) => {
      metrics.inFlight -= 1;
      if (res.writableEnded) return;
      res.statusCode = status;
      if (payload !== undefined) {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(payload));
      } else {
        res.end();
      }
    };

    try {
      if (hooks.onRequest) {
        const handled = await hooks.onRequest({
          req,
          res,
          url,
          body,
          auth,
          corrId,
          ifMatch,
          db,
          metrics,
          finish
        });
        if (handled) return;
      }

      if (auth !== `Bearer ${activeToken}`) {
        return finish(401, { error: 'Valid token is required' });
      }

      const match = /^\/api\/students(?:\/(\d{6}))?$/.exec(url.pathname);
      if (!match) {
        return finish(404, { error: 'Not found' });
      }

      const isuId = match[1];

      if (req.method === 'GET' && isuId) {
        const student = db.get(isuId);
        if (!student) return finish(404, { error: 'Student not found' });
        return finish(200, student);
      }

      if (req.method === 'POST' && !isuId) {
        const id = body.isuId;
        metrics.postCountByIsu.set(id, (metrics.postCountByIsu.get(id) || 0) + 1);
        if (db.has(id)) {
          return finish(409, { message: 'Student with this ISU ID already exists' });
        }
        const saved = { ...body, isInternational: Boolean(body.isInternational), notes: body.notes ?? null };
        db.set(id, saved);
        return finish(201, saved);
      }

      if (req.method === 'PUT' && isuId) {
        metrics.putCountByIsu.set(isuId, (metrics.putCountByIsu.get(isuId) || 0) + 1);
        const existing = db.get(isuId);
        if (!existing) {
          return finish(404, { message: 'Student not found' });
        }
        if (ifMatch) {
          const actualHash = computeRowHash(existing);
          if (actualHash !== ifMatch.replaceAll('"', '').trim().toLowerCase()) {
            return finish(412, { message: 'Student record was modified concurrently (rowHash mismatch)' });
          }
        }
        const updated = {
          isuId,
          fullName: body.fullName ?? existing.fullName,
          group: body.group ?? existing.group,
          dormitoryNumber: body.dormitoryNumber ?? existing.dormitoryNumber,
          room: body.room ?? existing.room,
          accommodationPeriod: body.accommodationPeriod ?? existing.accommodationPeriod,
          isInternational: body.isInternational ?? existing.isInternational,
          notes: body.notes ?? null
        };
        db.set(isuId, updated);
        return finish(200, updated);
      }

      return finish(405, { error: 'Method not allowed' });
    } catch (err) {
      metrics.inFlight -= 1;
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: err.message }));
      }
    }
  });

  return {
    db,
    metrics,
    setActiveToken(t) {
      activeToken = t;
    },
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      return `http://127.0.0.1:${port}/api`;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

function waitForEvent(manager, jobId, predicate, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      manager.off('job:event', onEvent);
      reject(new Error(`Timed out waiting for event on job ${jobId}`));
    }, timeoutMs);

    function onEvent(envelope) {
      if (jobId && envelope.jobId !== jobId) return;
      if (predicate(envelope.event)) {
        clearTimeout(timer);
        manager.off('job:event', onEvent);
        resolve(envelope.event);
      }
    }

    manager.on('job:event', onEvent);
  });
}

async function uploadCsvToManager(manager, csvText, opts = {}) {
  const buf = Buffer.from(csvText, 'utf8');
  const started = await manager.beginImport({
    ownerUsername: opts.ownerUsername || 'admin',
    ownerRole: opts.ownerRole || 'ADMIN',
    accessToken: opts.accessToken || 'token-v1',
    fileName: opts.fileName || 'students.csv',
    fileSize: buf.length,
    delimiter: opts.delimiter || 'auto'
  });

  const chunkSize = opts.chunkSize || 256;
  let seq = 0;
  for (let offset = 0; offset < buf.length; offset += chunkSize) {
    const slice = buf.subarray(offset, offset + chunkSize);
    const eof = offset + chunkSize >= buf.length;
    await manager.appendChunk({
      jobId: started.jobId,
      ownerUsername: opts.ownerUsername || 'admin',
      seq,
      data: slice,
      eof
    });
    seq += 1;
  }

  return started.jobId;
}

test('dry-run classifies all conflict types accurately and abort before commit performs 0 writes', async () => {
  const sUnchanged = {
    isuId: '100001',
    fullName: 'Unchanged User',
    group: 'P3278',
    dormitoryNumber: 1,
    room: 101,
    accommodationPeriod: '2025-09-01',
    isInternational: false,
    notes: 'same'
  };
  const sToUpdate = {
    isuId: '100002',
    fullName: 'Update Target',
    group: 'P3278',
    dormitoryNumber: 2,
    room: 201,
    accommodationPeriod: '2025-09-01',
    isInternational: false,
    notes: 'old'
  };
  const sStaleOriginal = {
    isuId: '100003',
    fullName: 'Stale Student',
    group: 'P3278',
    dormitoryNumber: 3,
    room: 301,
    accommodationPeriod: '2025-09-01',
    isInternational: false,
    notes: 'exported'
  };
  const sStaleNowInDb = { ...sStaleOriginal, room: 999 };
  const sDeletedOriginal = {
    isuId: '100004',
    fullName: 'Deleted Student',
    group: 'P3278',
    dormitoryNumber: 4,
    room: 401,
    accommodationPeriod: '2025-09-01',
    isInternational: true,
    notes: 'was here'
  };
  const sExistingDiff = {
    isuId: '100005',
    fullName: 'Existing Different',
    group: 'M3301',
    dormitoryNumber: 5,
    room: 501,
    accommodationPeriod: '2025-09-01',
    isInternational: false,
    notes: 'db note'
  };

  const mock = createMockJavaServer([sUnchanged, sToUpdate, sStaleNowInDb, sExistingDiff]);
  const baseUrl = await mock.start();
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lab6-imp-dry-'));
  const manager = new ImportManager({ javaBaseUrl: baseUrl, storageDir: tmpDir });
  await manager.init();

  try {
    const csv =
      formatCsvHeader({ delimiter: ',', includeBom: true }) +
      formatStudentCsvRow(sUnchanged) +
      `100002,Update Target,P3278,2,202,2025-09-01,false,updated,${computeRowHash(sToUpdate)}\r\n` +
      `100003,Stale Student,P3278,3,301,2025-09-01,false,my csv note,${computeRowHash(sStaleOriginal)}\r\n` +
      formatStudentCsvRow(sDeletedOriginal) +
      `100005,Existing Different,M3301,5,555,2025-09-01,false,csv note,\r\n` +
      `100006,Brand New,P3278,6,601,2025-09-01,true,fresh,\r\n` +
      `100007,Dup One,P3278,7,701,2025-09-01,false,first,\r\n` +
      `100007,Dup Two,P3278,7,702,2025-09-01,false,second,\r\n` +
      `badid,Bad Row,P3278,1,10,2025-02-30,false,invalid,\r\n`;

    const dryRunReady = waitForEvent(
      manager,
      null,
      (e) => e.type === 'import.progress' && e.payload.state === 'awaiting_confirmation'
    );

    const jobId = await uploadCsvToManager(manager, csv);
    const dryRunEvent = await dryRunReady;
    const report = dryRunEvent.payload.dryRunReport;

    assert.equal(report.summary.totalRows, 9);
    assert.equal(report.summary.unchanged, 1);
    assert.equal(report.summary.toUpdate, 1);
    assert.equal(report.summary.changedAfterExport, 1);
    assert.equal(report.summary.deletedAfterExport, 1);
    assert.equal(report.summary.existingDifferent, 1);
    assert.equal(report.summary.toCreate, 1);
    assert.equal(report.summary.duplicateInFile, 2);
    assert.equal(report.summary.validationErrors, 1);

    assert.ok(mock.metrics.requests.every((r) => r.corrId === jobId));
    assert.equal(mock.metrics.requests.filter((r) => r.method !== 'GET').length, 0);

    const donePromise = waitForEvent(manager, jobId, (e) => e.type === 'import.done');
    await manager.cancelImport({ jobId, ownerUsername: 'admin', reason: 'abort_after_dry_run' });
    const doneEvent = await donePromise;

    assert.equal(doneEvent.payload.state, 'aborted');
    assert.equal(mock.metrics.requests.filter((r) => r.method !== 'GET').length, 0);
  } finally {
    await manager.shutdown();
    await mock.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('commit skip vs overwrite, live 412/404/422 mapping, and idempotent re-run performs 0 writes', async () => {
  const sUpdate = {
    isuId: '200001',
    fullName: 'Alpha Student',
    group: 'P3278',
    dormitoryNumber: 1,
    room: 101,
    accommodationPeriod: '2025-09-01',
    isInternational: false,
    notes: 'v1'
  };
  const sStale = {
    isuId: '200002',
    fullName: 'Beta Student',
    group: 'P3278',
    dormitoryNumber: 2,
    room: 201,
    accommodationPeriod: '2025-09-01',
    isInternational: false,
    notes: 'v1'
  };
  const sDeleted = {
    isuId: '200003',
    fullName: 'Gamma Student',
    group: 'P3278',
    dormitoryNumber: 3,
    room: 301,
    accommodationPeriod: '2025-09-01',
    isInternational: true,
    notes: 'gone'
  };

  const mock = createMockJavaServer([sUpdate, { ...sStale, room: 888 }]);
  const baseUrl = await mock.start();
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lab6-imp-commit-'));
  const manager = new ImportManager({ javaBaseUrl: baseUrl, storageDir: tmpDir });
  await manager.init();

  try {
    const csv =
      formatCsvHeader() +
      `200001,Alpha Student,P3278,1,105,2025-09-01,false,v2,${computeRowHash(sUpdate)}\r\n` +
      `200002,Beta Student,P3278,2,202,2025-09-01,false,csv-v2,${computeRowHash(sStale)}\r\n` +
      formatStudentCsvRow(sDeleted) +
      `200004,Delta New,M3301,4,404,2025-09-01,false,created,\r\n`;

    // 1) Commit with policy = "skip"
    let readyP = waitForEvent(manager, null, (e) => e.payload?.state === 'awaiting_confirmation');
    let jobId = await uploadCsvToManager(manager, csv);
    await readyP;

    let doneP = waitForEvent(manager, jobId, (e) => e.type === 'import.done');
    await manager.commitImport({ jobId, ownerUsername: 'admin', policy: 'skip' });
    let done = await doneP;

    assert.equal(done.payload.state, 'completed');
    assert.equal(done.payload.summary.created, 1);
    assert.equal(done.payload.summary.updated, 1);
    assert.equal(done.payload.summary.skipped, 2);
    assert.equal(mock.db.get('200001').room, 105);
    assert.equal(mock.db.get('200002').room, 888);
    assert.equal(mock.db.has('200003'), false);
    assert.equal(mock.db.get('200004').fullName, 'Delta New');

    const putReq = mock.metrics.requests.find((r) => r.method === 'PUT' && r.pathname.endsWith('/200001'));
    assert.equal(putReq.ifMatch, computeRowHash(sUpdate));
    assert.equal(putReq.corrId, jobId);

    // 2) Re-run the EXACT same file with "overwrite"
    const writesBefore = mock.metrics.requests.filter((r) => r.method !== 'GET').length;
    readyP = waitForEvent(manager, null, (e) => e.payload?.state === 'awaiting_confirmation');
    jobId = await uploadCsvToManager(manager, csv);
    await readyP;

    doneP = waitForEvent(manager, jobId, (e) => e.type === 'import.done');
    await manager.commitImport({ jobId, ownerUsername: 'admin', policy: 'overwrite' });
    done = await doneP;

    assert.equal(done.payload.summary.unchanged, 2);
    assert.equal(done.payload.summary.updated, 1);
    assert.equal(done.payload.summary.created, 1);
    assert.equal(mock.db.get('200002').room, 202);
    assert.equal(mock.db.has('200003'), true);
    const writesAfterOverwrite = mock.metrics.requests.filter((r) => r.method !== 'GET').length;
    assert.equal(writesAfterOverwrite - writesBefore, 2);

    // 3) Re-run a third time -> ALL 4 rows UNCHANGED -> ZERO writes!
    readyP = waitForEvent(manager, null, (e) => e.payload?.state === 'awaiting_confirmation');
    jobId = await uploadCsvToManager(manager, csv);
    await readyP;

    doneP = waitForEvent(manager, jobId, (e) => e.type === 'import.done');
    await manager.commitImport({ jobId, ownerUsername: 'admin', policy: 'overwrite' });
    done = await doneP;

    assert.equal(done.payload.summary.unchanged, 4);
    assert.equal(done.payload.summary.created, 0);
    assert.equal(done.payload.summary.updated, 0);
    assert.equal(mock.metrics.requests.filter((r) => r.method !== 'GET').length, writesAfterOverwrite);
  } finally {
    await manager.shutdown();
    await mock.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('bounded concurrency, GET/PUT retry, ambiguous POST re-read recovery, and live 412 race detection', async () => {
  const existing = {
    isuId: '300001',
    fullName: 'Race Target',
    group: 'P3278',
    dormitoryNumber: 1,
    room: 100,
    accommodationPeriod: '2025-09-01',
    isInternational: false,
    notes: 'initial'
  };
  const existing2 = {
    isuId: '300002',
    fullName: 'Retry Put Target',
    group: 'P3278',
    dormitoryNumber: 2,
    room: 200,
    accommodationPeriod: '2025-09-01',
    isInternational: false,
    notes: 'before'
  };

  let getFailOnce = false;
  let putFailOnce = false;
  let ambiguousPostTriggered = false;

  const mock = createMockJavaServer([existing, existing2], {
    async onRequest({ req, url, body, db, metrics, finish }) {
      await new Promise((r) => setTimeout(r, 15));

      // Transient 503 on first GET of 300001 -> must retry & succeed
      if (req.method === 'GET' && url.pathname.endsWith('/300001') && !getFailOnce) {
        getFailOnce = true;
        finish(503, { error: 'Transient GET failure' });
        return true;
      }

      // Ambiguous POST on 300010: server commits row, then responds 503 ->
      // worker must NOT re-POST, must re-read GET and confirm creation via rowHash!
      if (req.method === 'POST' && body?.isuId === '300010' && !ambiguousPostTriggered) {
        ambiguousPostTriggered = true;
        metrics.postCountByIsu.set('300010', (metrics.postCountByIsu.get('300010') || 0) + 1);
        db.set('300010', { ...body, isInternational: Boolean(body.isInternational), notes: body.notes ?? null });
        finish(503, { error: 'Gateway timeout after commit' });
        return true;
      }

      // Transient 503 on first PUT for 300002 -> must retry PUT & succeed
      if (req.method === 'PUT' && url.pathname.endsWith('/300002') && !putFailOnce) {
        putFailOnce = true;
        finish(503, { error: 'Transient PUT failure' });
        return true;
      }

      return false;
    }
  });

  const baseUrl = await mock.start();
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lab6-imp-retry-'));
  const manager = new ImportManager({
    javaBaseUrl: baseUrl,
    storageDir: tmpDir,
    limits: { concurrency: 3, retryBaseDelayMs: 5 }
  });
  await manager.init();

  try {
    let csv =
      formatCsvHeader() +
      `300001,Race Target,P3278,1,199,2025-09-01,false,import-edit,${computeRowHash(existing)}\r\n` +
      `300002,Retry Put Target,P3278,2,299,2025-09-01,false,after,${computeRowHash(existing2)}\r\n`;

    // Use letters-only fullName (matches strict frontend regex rule!)
    for (let i = 10; i < 22; i += 1) {
      const letter = String.fromCharCode(65 + (i - 10)); // A..L
      csv += `3000${i},Student ${letter},P3278,3,${300 + i},2025-09-01,false,row ${i},\r\n`;
    }

    const readyP = waitForEvent(manager, null, (e) => e.payload?.state === 'awaiting_confirmation');
    const jobId = await uploadCsvToManager(manager, csv);
    await readyP;

    // Simulate another admin editing 300001 right between dry-run and commit
    mock.db.set('300001', { ...existing, room: 777, notes: 'other admin won' });

    const doneP = waitForEvent(manager, jobId, (e) => e.type === 'import.done');
    await manager.commitImport({ jobId, ownerUsername: 'admin', policy: 'skip' });
    const done = await doneP;

    assert.ok(mock.metrics.maxInFlight <= 3, `Expected maxInFlight <= 3, got ${mock.metrics.maxInFlight}`);
    assert.equal(mock.metrics.postCountByIsu.get('300010'), 1);
    assert.equal(mock.db.has('300010'), true);
    assert.equal(mock.db.get('300002').room, 299);
    assert.equal(mock.db.get('300001').room, 777);
    assert.equal(done.payload.state, 'completed_with_errors');
    assert.equal(done.payload.summary.created, 12);
    assert.equal(done.payload.summary.updated, 1);
    assert.equal(done.payload.summary.conflicts, 1);
    assert.equal(done.payload.conflicts[0].type, 'RACE_CONFLICT');
    assert.equal(done.payload.conflicts[0].isuId, '300001');
  } finally {
    await manager.shutdown();
    await mock.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('expired token pauses job as WAITING_FOR_TOKEN and resumes on token update (never using refresh token)', async () => {
  let expiredOnce = false;
  const mock = createMockJavaServer([], {
    initialToken: 'token-v1',
    onRequest({ req }) {
      if (req.method === 'POST' && !expiredOnce) {
        expiredOnce = true;
        mock.setActiveToken('token-v2');
      }
      return false;
    }
  });
  const baseUrl = await mock.start();

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lab6-imp-token-'));
  const manager = new ImportManager({
    javaBaseUrl: baseUrl,
    storageDir: tmpDir,
    limits: { concurrency: 2 }
  });
  await manager.init();

  try {
    const csv =
      formatCsvHeader() +
      `400001,Token One,P3278,1,101,2025-09-01,false,a,\r\n` +
      `400002,Token Two,P3278,1,102,2025-09-01,false,b,\r\n` +
      `400003,Token Three,P3278,1,103,2025-09-01,false,c,\r\n`;

    const readyP = waitForEvent(manager, null, (e) => e.payload?.state === 'awaiting_confirmation');
    const jobId = await uploadCsvToManager(manager, csv, { accessToken: 'token-v1' });
    await readyP;

    const waitingP = waitForEvent(manager, jobId, (e) => e.payload?.state === 'waiting_for_token');
    const doneP = waitForEvent(manager, jobId, (e) => e.type === 'import.done');

    await manager.commitImport({ jobId, ownerUsername: 'admin', policy: 'skip' });
    await waitingP;

    assert.equal(manager.getJobStatus({ jobId, ownerUsername: 'admin' }).state, 'waiting_for_token');

    manager.updateToken({ jobId, ownerUsername: 'admin', accessToken: 'token-v2' });
    const done = await doneP;

    assert.equal(done.payload.state, 'completed');
    assert.equal(done.payload.summary.created, 3);
    assert.equal(mock.db.size, 3);
    assert.equal(mock.metrics.requests.some((r) => r.pathname.includes('/auth/')), false);
  } finally {
    await manager.shutdown();
    await mock.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('atomic persistence marks unfinished jobs INTERRUPTED after restart and never stores accessToken', async () => {
  const mock = createMockJavaServer([], { initialToken: 'super-secret-jwt-value' });
  const baseUrl = await mock.start();
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lab6-imp-persist-'));
  const manager1 = new ImportManager({ javaBaseUrl: baseUrl, storageDir: tmpDir });
  await manager1.init();

  try {
    const csv = formatCsvHeader() + `500001,Persist Student,P3278,1,101,2025-09-01,false,note,\r\n`;
    const readyP = waitForEvent(manager1, null, (e) => e.payload?.state === 'awaiting_confirmation');
    const jobId = await uploadCsvToManager(manager1, csv, { accessToken: 'super-secret-jwt-value' });
    await readyP;

    const persistedRaw = await readFile(path.join(tmpDir, 'import-jobs.json'), 'utf8');
    assert.ok(persistedRaw.includes(jobId));
    assert.ok(!persistedRaw.includes('super-secret-jwt-value'), 'accessToken must NEVER be written to disk');

    // Simulate service restart while job is still awaiting_confirmation
    await manager1.shutdown();

    const manager2 = new ImportManager({ javaBaseUrl: baseUrl, storageDir: tmpDir });
    await manager2.init();

    const recovered = manager2.getJobStatus({ jobId, ownerUsername: 'admin' });
    assert.equal(recovered.state, 'interrupted');
    assert.equal(recovered.error.code, 'INTERRUPTED');
    await manager2.shutdown();
  } finally {
    await mock.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('killing worker mid-job and uncaught worker error never crash server and release slot cleanly', async () => {
  let resolveFirstRequest;
  const firstRequestSeen = new Promise((r) => {
    resolveFirstRequest = r;
  });

  const mock = createMockJavaServer([], {
    async onRequest() {
      resolveFirstRequest?.();
      await new Promise((r) => setTimeout(r, 120));
      return false;
    }
  });
  const baseUrl = await mock.start();
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lab6-imp-kill-'));
  const manager = new ImportManager({ javaBaseUrl: baseUrl, storageDir: tmpDir });
  await manager.init();

  try {
    // 1) Wait until worker is genuinely mid-job (in-flight HTTP), then kill it via worker.terminate()
    const csv =
      formatCsvHeader() +
      Array.from({ length: 10 }, (_, i) => {
        const letter = String.fromCharCode(65 + i);
        return `60000${i},Kill Test ${letter},P3278,1,${100 + i},2025-09-01,false,x,\r\n`;
      }).join('');

    const jobId = await uploadCsvToManager(manager, csv);
    const doneP = waitForEvent(manager, jobId, (e) => e.type === 'import.done');

    await firstRequestSeen;
    const worker = manager._getActiveWorker(jobId);
    assert.ok(worker, 'Expected active worker');
    await worker.terminate();

    const done = await doneP;
    assert.equal(done.payload.state, 'failed');
    assert.ok(
      ['WORKER_CRASHED', 'WORKER_EXITED_EARLY'].includes(done.payload.error.code),
      `Unexpected error code: ${done.payload.error.code}`
    );
    assert.equal(manager.activeJobId, null, 'Concurrency slot must be released after worker kill');

    // 2) Verify a subsequent job runs cleanly after worker kill
    const smallCsv = formatCsvHeader() + `600099,Recovered Job,P3278,1,199,2025-09-01,false,ok,\r\n`;
    const readyP2 = waitForEvent(manager, null, (e) => e.payload?.state === 'awaiting_confirmation');
    const jobId2 = await uploadCsvToManager(manager, smallCsv);
    await readyP2;
    const doneP2 = waitForEvent(manager, jobId2, (e) => e.type === 'import.done');
    await manager.cancelImport({ jobId: jobId2, ownerUsername: 'admin' });
    await doneP2;

    // 3) Uncaught exception inside worker ('error' event) does not crash server
    const crashWorkerPath = path.join(tmpDir, 'crashWorker.mjs');
    await writeFile(crashWorkerPath, 'setTimeout(() => { throw new Error("Simulated worker boom"); }, 10);\n', 'utf8');

    const crashMgr = new ImportManager({
      javaBaseUrl: baseUrl,
      storageDir: path.join(tmpDir, 'crash-store'),
      workerUrl: new URL(`file:///${crashWorkerPath.replace(/\\/g, '/')}`)
    });
    await crashMgr.init();

    const crashDoneP = waitForEvent(crashMgr, null, (e) => e.type === 'import.done');
    await uploadCsvToManager(crashMgr, smallCsv);
    const crashDone = await crashDoneP;
    assert.equal(crashDone.payload.state, 'failed');
    assert.equal(crashDone.payload.error.code, 'WORKER_CRASHED');
    assert.match(crashDone.payload.error.message, /Simulated worker boom/);
    await crashMgr.shutdown();
  } finally {
    await manager.shutdown();
    await mock.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('enforces ADMIN RBAC, job ownership, and single active import concurrency', async () => {
  const mock = createMockJavaServer([]);
  const baseUrl = await mock.start();
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lab6-imp-rbac-'));
  const manager = new ImportManager({ javaBaseUrl: baseUrl, storageDir: tmpDir });
  await manager.init();

  try {
    await assert.rejects(
      manager.beginImport({
        ownerUsername: 'student_user',
        ownerRole: 'USER',
        accessToken: 'token-v1',
        fileName: 'test.csv',
        fileSize: 100
      }),
      (err) => err instanceof ImportError && err.code === 'FORBIDDEN'
    );

    const started = await manager.beginImport({
      ownerUsername: 'admin1',
      ownerRole: 'ADMIN',
      accessToken: 'token-v1',
      fileName: 'test.csv',
      fileSize: 100
    });

    assert.throws(
      () => manager.getJobStatus({ jobId: started.jobId, ownerUsername: 'admin2' }),
      (err) => err instanceof ImportError && err.code === 'FORBIDDEN'
    );

    await assert.rejects(
      manager.beginImport({
        ownerUsername: 'admin2',
        ownerRole: 'ADMIN',
        accessToken: 'token-v1',
        fileName: 'second.csv',
        fileSize: 100
      }),
      (err) => err instanceof ImportError && err.code === 'JOB_BUSY'
    );

    await manager.cancelImport({ jobId: started.jobId, ownerUsername: 'admin1' });
  } finally {
    await manager.shutdown();
    await mock.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});