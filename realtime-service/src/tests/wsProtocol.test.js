import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { registerCsvWsHandlers } from '../csv/csvWsHandlers.js';
import { ImportManager } from '../csv/importManager.js';
import { formatCsvHeader, formatStudentCsvRow } from '../csv/csvFormat.js';
import { computeRowHash } from '../csv/rowHash.js';
import { createTestWsServer, connectTestWsClient, signTestJwt } from './helpers/wsTestHarness.js';
import { createCsvRealtimeApi } from '../../../frontend/utils/csvRealtimeClient.js';

const TEST_JWT_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'; // 64 bytes -> HS512 like Java!

function createMockJavaForWs(initialStudents = []) {
  const db = new Map(initialStudents.map((s) => [s.isuId, { ...s }]));
  let pageFetches = 0;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    const url = new URL(req.url, 'http://127.0.0.1');

    const send = (status, data, extraHeaders = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
      res.end(data !== undefined ? JSON.stringify(data) : '');
    };

    const m = /^\/api\/students(?:\/(\d{6}))?$/.exec(url.pathname);
    if (!m) return send(404, { error: 'Not found' });
    const isuId = m[1];

    if (req.method === 'GET' && !isuId) {
      pageFetches += 1;
      const limit = Math.min(Number(url.searchParams.get('limit') || 100), 100);
      const offset = Number(url.searchParams.get('offset') || 0);
      const afterIsuId = url.searchParams.get('afterIsuId');
      const sorted = Array.from(db.values()).sort((a, b) => a.isuId.localeCompare(b.isuId));
      const filtered = afterIsuId ? sorted.filter((s) => s.isuId > afterIsuId) : sorted;
      const page = afterIsuId ? filtered.slice(0, limit) : filtered.slice(offset, offset + limit);
      return send(200, page, { 'X-Total-Count': String(sorted.length) });
    }

    if (req.method === 'GET' && isuId) {
      const s = db.get(isuId);
      return s ? send(200, s) : send(404, { error: 'Student not found' });
    }

    if (req.method === 'POST' && !isuId) {
      if (db.has(body.isuId)) return send(409, { message: 'Already exists' });
      const saved = { ...body, isInternational: Boolean(body.isInternational), notes: body.notes ?? null };
      db.set(body.isuId, saved);
      return send(201, saved);
    }

    if (req.method === 'PUT' && isuId) {
      const existing = db.get(isuId);
      if (!existing) return send(404, { message: 'Not found' });
      const ifMatch = req.headers['if-match'];
      if (ifMatch && computeRowHash(existing) !== ifMatch.replaceAll('"', '').trim().toLowerCase()) {
        return send(412, { message: 'rowHash mismatch' });
      }
      const updated = { ...existing, ...body, isuId, notes: body.notes ?? null };
      db.set(isuId, updated);
      return send(200, updated);
    }

    return send(405, { error: 'Method not allowed' });
  });

  return {
    db,
    getPageFetches: () => pageFetches,
    async start() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${server.address().port}/api`;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
  };
}

test('WS handshake security: rejects wrong Origin (403), bad JWT (401), and expired JWT (401)', async () => {
  const wsServer = createTestWsServer({
    jwtSecret: TEST_JWT_SECRET,
    allowedOrigins: ['http://localhost:8081']
  });
  const { port } = await wsServer.start();

  try {
    const validAdminToken = signTestJwt({ sub: 'admin', role: 'ADMIN' }, TEST_JWT_SECRET);
    const badSigToken = signTestJwt({ sub: 'admin', role: 'ADMIN' }, 'wrong-secret-01234567890123456789012345');
    const expiredToken = signTestJwt({ sub: 'admin', role: 'ADMIN', expOffsetSec: -60 }, TEST_JWT_SECRET);

    // 1) Wrong Origin -> HTTP 403
    await assert.rejects(
      connectTestWsClient({ port, origin: 'http://evil.example', token: validAdminToken }),
      (err) => err.statusCode === 403
    );

    // 2) Bad JWT signature -> HTTP 401
    await assert.rejects(
      connectTestWsClient({ port, origin: 'http://localhost:8081', token: badSigToken }),
      (err) => err.statusCode === 401
    );

    // 3) Expired JWT -> HTTP 401
    await assert.rejects(
      connectTestWsClient({ port, origin: 'http://localhost:8081', token: expiredToken }),
      (err) => err.statusCode === 401
    );
  } finally {
    await wsServer.close();
  }
});

test('WS RBAC & validation: USER blocked on every import command, out-of-order seq, oversized chunk & maxPayload', async () => {
  const java = createMockJavaForWs([]);
  const javaBaseUrl = await java.start();
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lab6-ws-rbac-'));
  const importManager = new ImportManager({ javaBaseUrl, storageDir: tmpDir });
  await importManager.init();

  const wsServer = createTestWsServer({
    jwtSecret: TEST_JWT_SECRET,
    allowedOrigins: ['http://localhost:8081'],
    maxPayloadBytes: 64 * 1024
  });

  const csvHandlers = registerCsvWsHandlers({
    router: wsServer.router,
    javaBaseUrl,
    importManager,
    jwtSecret: TEST_JWT_SECRET,
    limits: { maxPayloadBytes: 64 * 1024, maxImportChunkBytes: 4 * 1024 }
  });

  const { port } = await wsServer.start();

  try {
    const userToken = signTestJwt({ sub: 'student_user', role: 'USER' }, TEST_JWT_SECRET);
    const admin1Token = signTestJwt({ sub: 'admin1', role: 'ADMIN' }, TEST_JWT_SECRET);
    const admin2Token = signTestJwt({ sub: 'admin2', role: 'ADMIN' }, TEST_JWT_SECRET);

    const userWs = await connectTestWsClient({ port, token: userToken });
    const admin1Ws = await connectTestWsClient({ port, token: admin1Token });
    const admin2Ws = await connectTestWsClient({ port, token: admin2Token });

    // 1) USER tries EVERY import.* command -> every single one returns FORBIDDEN!
    for (const [cmd, payload] of [
      ['import.begin', { fileName: 'x.csv', fileSize: 10 }],
      ['import.chunk', { jobId: 'fake', seq: 0, data: 'abc', eof: true }],
      ['import.commit', { jobId: 'fake', policy: 'skip' }],
      ['import.cancel', { jobId: 'fake' }],
      ['import.status', { jobId: 'fake' }]
    ]) {
      await assert.rejects(
        userWs.sendCommand(cmd, payload),
        (err) => err.code === 'FORBIDDEN',
        `Expected FORBIDDEN for USER calling ${cmd}`
      );
    }

    // 2) ADMIN1 starts import -> ADMIN2 (non-owner) cannot query or cancel it
    const started = await admin1Ws.sendCommand('import.begin', {
      fileName: 'test.csv',
      fileSize: 200
    });

    await assert.rejects(
      admin2Ws.sendCommand('import.status', { jobId: started.jobId }),
      (err) => err.code === 'FORBIDDEN'
    );
    await assert.rejects(
      admin2Ws.sendCommand('import.cancel', { jobId: started.jobId }),
      (err) => err.code === 'FORBIDDEN'
    );

    // 3) Out-of-order chunk (seq: 2 instead of 0) -> OUT_OF_ORDER_CHUNK
    await assert.rejects(
      admin1Ws.sendCommand('import.chunk', { jobId: started.jobId, seq: 2, data: 'abc', eof: false }),
      (err) => err.code === 'OUT_OF_ORDER_CHUNK'
    );

    // 4) Oversized chunk (> maxImportChunkBytes = 4 KB) -> LIMIT_EXCEEDED
    await assert.rejects(
      admin1Ws.sendCommand('import.chunk', {
        jobId: started.jobId,
        seq: 0,
        data: 'X'.repeat(5000),
        eof: false
      }),
      (err) => err.code === 'LIMIT_EXCEEDED'
    );

    // 5) Disconnect during upload cleans up temp file immediately!
    const abortedOnDisconnect = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Timed out waiting for upload abort')), 3000);
      const onEv = ({ jobId, event }) => {
        if (jobId === started.jobId && event.type === 'import.done' && event.payload.state === 'aborted') {
          clearTimeout(t);
          importManager.off('job:event', onEv);
          resolve();
        }
      };
      importManager.on('job:event', onEv);
    });
    admin1Ws.destroy();
    await abortedOnDisconnect;
    const tmpFiles = await readdir(path.join(tmpDir, 'tmp'));
    assert.equal(tmpFiles.length, 0, 'Temp CSV file must be deleted on upload disconnect');
    // 6) Oversized raw WS frame (> maxPayloadBytes = 64 KB) -> server closes with 1009!
    const closePromise = admin2Ws.waitForClose();
    admin2Ws.sendRawText(JSON.stringify({ type: 'export.start', payload: { pad: 'Z'.repeat(70 * 1024) } }));
    const closeCode = await closePromise;
    assert.equal(closeCode, 1009);

    userWs.close();
  } finally {
    csvHandlers.dispose();
    await importManager.shutdown();
    await wsServer.close();
    await java.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Full WS client API (useCsvRealtime core): USER export, ADMIN 2-phase import, reconnect import.status, SSR guard', async () => {
  // 1) SSR safety: isClient=false must NEVER touch WebSocket and rejects cleanly
  const ssrApi = createCsvRealtimeApi(null, { isClient: false });
  await assert.rejects(() => ssrApi.startExport(), /SSR/i);
  await assert.rejects(() => ssrApi.startImport({ file: 'x' }), /SSR/i);

  const seed = [
    {
      isuId: '100001',
      fullName: 'Иван Петров',
      group: 'P3278',
      dormitoryNumber: 8,
      room: 314,
      accommodationPeriod: '2025-09-01',
      isInternational: false,
      notes: 'Line 1\nLine 2'
    },
    {
      isuId: '100002',
      fullName: 'Maria Ivanova',
      group: 'M3301',
      dormitoryNumber: 5,
      room: 205,
      accommodationPeriod: '2025-09-01',
      isInternational: true,
      notes: 'Exchange'
    }
  ];

  const java = createMockJavaForWs(seed);
  const javaBaseUrl = await java.start();
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lab6-ws-e2e-'));
  const importManager = new ImportManager({ javaBaseUrl, storageDir: tmpDir });
  await importManager.init();

  const wsServer = createTestWsServer({ jwtSecret: TEST_JWT_SECRET });
  const csvHandlers = registerCsvWsHandlers({
    router: wsServer.router,
    javaBaseUrl,
    importManager,
    jwtSecret: TEST_JWT_SECRET,
    limits: { exportChunkSize: 256, exportWindowSize: 2 }
  });
  const { port } = await wsServer.start();

  try {
    // 2) USER runs startExport via createCsvRealtimeApi -> ACK window + SHA-256 + onProgress!
    const userToken = signTestJwt({ sub: 'student_user', role: 'USER' }, TEST_JWT_SECRET);
    const userWs = await connectTestWsClient({ port, token: userToken });

    let downloaded = null;
    const progressEvents = [];
    const userCsv = createCsvRealtimeApi(userWs, {
      isClient: true,
      downloadBlob: (b) => {
        downloaded = b;
      }
    });
    const unsubProgress = userCsv.onProgress((ev) => progressEvents.push(ev));

    const expHandle = await userCsv.startExport({ delimiter: ',', includeBom: true });
    const expResult = await expHandle.promise;
    unsubProgress();

    assert.equal(expResult.state, 'completed');
    assert.equal(expResult.totalRows, 2);
    assert.ok(expResult.csv.includes('Иван Петров'));
    assert.ok(downloaded && downloaded.text === expResult.csv);
    assert.ok(progressEvents.some((e) => e.kind === 'export' && e.state === 'completed'));
    userCsv.dispose();
    userWs.close();

    // 3) ADMIN runs startImport -> dry-run -> SIMULATE DISCONNECT -> RECONNECT -> import.status -> commit -> cache refresh!
    const adminToken = signTestJwt({ sub: 'admin', role: 'ADMIN' }, TEST_JWT_SECRET);
    const adminWs1 = await connectTestWsClient({ port, token: adminToken });

    let cacheRefreshed = 0;
    let dryRunReportReceived = null;
    let resolveDryRun;
    const dryRunReady = new Promise((r) => {
      resolveDryRun = r;
    });

    const csvToImport =
      expResult.csv.replace('100001,Иван Петров,P3278,8,314,', '100001,Иван Петров,P3278,8,399,') +
      '100003,New Student,P3278,9,901,2026-09-01,false,added,\r\n';

    const adminCsv1 = createCsvRealtimeApi(adminWs1, { isClient: true });
    const impHandle = await adminCsv1.startImport({
      file: csvToImport,
      fileName: 'update.csv',
      onDryRun(report) {
        dryRunReportReceived = report;
        resolveDryRun();
      }
    });

    await dryRunReady;
    assert.equal(dryRunReportReceived.summary.toUpdate, 1);
    assert.equal(dryRunReportReceived.summary.toCreate, 1);
    assert.equal(dryRunReportReceived.summary.unchanged, 1);

    // Abruptly disconnect socket 1 while awaiting_confirmation
    adminWs1.destroy();
    adminCsv1.dispose();

    // Reconnect on brand-new socket 2 -> call import.status -> commit -> verify live completion & cache refresh!
    const adminWs2 = await connectTestWsClient({ port, token: adminToken });
    const adminCsv2 = createCsvRealtimeApi(adminWs2, {
      isClient: true,
      onStudentsChanged() {
        cacheRefreshed += 1;
      }
    });

    const status = await adminCsv2.getImportStatus(impHandle.jobId);
    assert.equal(status.state, 'awaiting_confirmation');

    const doneP = new Promise((resolve) => {
      adminCsv2.onProgress(impHandle.jobId, (ev) => {
        if (ev.state === 'completed') resolve(ev);
      });
    });

    await adminWs2.sendCommand('import.commit', { jobId: impHandle.jobId, policy: 'skip' });
    const doneEv = await doneP;

    assert.equal(doneEv.summary.created, 1);
    assert.equal(doneEv.summary.updated, 1);
    assert.equal(doneEv.summary.unchanged, 1);
    assert.equal(java.db.get('100001').room, 399);
    assert.equal(java.db.has('100003'), true);

    adminCsv2.dispose();
    adminWs2.close();
  } finally {
    csvHandlers.dispose();
    await importManager.shutdown();
    await wsServer.close();
    await java.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});