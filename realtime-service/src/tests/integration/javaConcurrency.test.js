import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createExportJob } from '../../csv/exportStream.js';
import { ImportManager } from '../../csv/importManager.js';
import { computeRowHash } from '../../csv/rowHash.js';

const BASE_URL = process.env.JAVA_TEST_BASE_URL || 'http://localhost:8081/api';

async function login(username, password) {
  const res = await fetch(`${BASE_URL}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  assert.equal(res.status, 200, `Login failed for ${username}`);
  const data = await res.json();
  return data.accessToken;
}

async function apiJson(method, suffix, token, body, extraHeaders = {}) {
  const res = await fetch(`${BASE_URL}${suffix}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...extraHeaders
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, data: json, headers: res.headers };
}

function waitForEvent(manager, jobId, predicate, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      manager.off('job:event', onEvent);
      reject(new Error(`Timed out waiting for event on job ${jobId}`));
    }, timeoutMs);

    function onEvent(env) {
      if (jobId && env.jobId !== jobId) return;
      if (predicate(env.event)) {
        clearTimeout(timer);
        manager.off('job:event', onEvent);
        resolve(env.event);
      }
    }

    manager.on('job:event', onEvent);
  });
}

test('Java atomic If-Match + SELECT FOR UPDATE: Node rowHash matches Java & two admins at once yield [200, 412]', async () => {
  const tokenA = await login('admin', 'admin123');
  const tokenB = await login('admin', 'admin123');
  const testIds = ['888801', '888802'];

  // Pre-clean in case a prior interrupted run left them behind
  for (const id of testIds) {
    await apiJson('DELETE', `/students/${id}`, tokenA);
  }

  try {
    // 1) Cross-language rowHash parity (Cyrillic + multiline notes!)
    const s1 = {
      isuId: '888801',
      fullName: 'Ярослав Смирнов',
      group: 'P3278',
      dormitoryNumber: 8,
      room: 101,
      accommodationPeriod: '2025-09-01',
      isInternational: true,
      notes: 'Строка 1\nСтрока 2 — тест'
    };

    const created1 = await apiJson('POST', '/students', tokenA, s1);
    assert.equal(created1.status, 201);

    const nodeHash1 = computeRowHash(created1.data);

    // PUT with exact Node-computed rowHash -> proves Java StudentHashUtil matches Node byte-for-byte!
    const { isuId: _id1, ...update1 } = { ...s1, room: 102 };
    const matchedPut = await apiJson('PUT', '/students/888801', tokenA, update1, {
      'If-Match': nodeHash1,
      'X-Correlation-Id': 'parity-check-1'
    });
    assert.equal(matchedPut.status, 200, `Expected 200 with matching If-Match, got ${matchedPut.status}: ${JSON.stringify(matchedPut.data)}`);
    assert.equal(matchedPut.data.room, 102);

    // Repeat PUT with now-stale nodeHash1 -> Java MUST reject with 412 Precondition Failed!
    const stalePut = await apiJson('PUT', '/students/888801', tokenA, { ...update1, room: 103 }, {
      'If-Match': nodeHash1
    });
    assert.equal(stalePut.status, 412);

    // 2) Two admins at once racing on the SAME student (888802) with the SAME If-Match!
    const s2 = {
      isuId: '888802',
      fullName: 'Concurrent Target',
      group: 'M3301',
      dormitoryNumber: 5,
      room: 200,
      accommodationPeriod: '2025-09-01',
      isInternational: false,
      notes: 'initial'
    };
    const created2 = await apiJson('POST', '/students', tokenA, s2);
    assert.equal(created2.status, 201);

    const initialHash2 = computeRowHash(created2.data);
    const { isuId: _id2, ...base2 } = s2;

    const [resA, resB] = await Promise.all([
      apiJson('PUT', '/students/888802', tokenA, { ...base2, room: 301, notes: 'admin A' }, {
        'If-Match': initialHash2,
        'X-Correlation-Id': 'admin-A-race'
      }),
      apiJson('PUT', '/students/888802', tokenB, { ...base2, room: 402, notes: 'admin B' }, {
        'If-Match': initialHash2,
        'X-Correlation-Id': 'admin-B-race'
      })
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 412], `Expected exactly one 200 and one 412, got ${JSON.stringify(statuses)}`);

    const winnerRoom = resA.status === 200 ? 301 : 402;
    const finalRecord = await apiJson('GET', '/students/888802', tokenA);
    assert.equal(finalRecord.status, 200);
    assert.equal(finalRecord.data.room, winnerRoom);
  } finally {
    for (const id of testIds) {
      await apiJson('DELETE', `/students/${id}`, tokenA);
    }
  }
});

test('Live E2E: keyset export -> 2nd admin edits/deletes -> worker dry-run & commit catches live 412/404 races', async () => {
  const token = await login('admin', 'admin123');
  const testIds = ['888803', '888804'];

  for (const id of testIds) {
    await apiJson('DELETE', `/students/${id}`, token);
  }

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lab6-live-e2e-'));
  const manager = new ImportManager({ javaBaseUrl: BASE_URL, storageDir: tmpDir });
  await manager.init();

  try {
    const s3 = {
      isuId: '888803',
      fullName: 'Live Race Edit',
      group: 'P3278',
      dormitoryNumber: 4,
      room: 401,
      accommodationPeriod: '2025-09-01',
      isInternational: false,
      notes: 'original'
    };
    const s4 = {
      isuId: '888804',
      fullName: 'Live Race Delete',
      group: 'P3278',
      dormitoryNumber: 4,
      room: 402,
      accommodationPeriod: '2025-09-01',
      isInternational: false,
      notes: 'to be deleted'
    };

    assert.equal((await apiJson('POST', '/students', token, s3)).status, 201);
    assert.equal((await apiJson('POST', '/students', token, s4)).status, 201);

    // 1) Export using keyset paging (afterIsuId) with pageSize=2 across real Java!
    let exportedCsv = '';
    const exportJob = createExportJob({
      javaBaseUrl: BASE_URL,
      getAccessToken: () => token,
      pageSize: 2,
      useKeyset: true,
      useAckWindow: true,
      sink: {
        async sendChunk(c) {
          exportedCsv += c.data;
          exportJob.ack(c.seq);
        }
      }
    });
    const expRes = await exportJob.promise;
    assert.ok(expRes.totalRows >= 5);
    assert.ok(exportedCsv.includes('888803'));
    assert.ok(exportedCsv.includes('888804'));

    // Modify 888803 & 888804 in our CSV copy (keeping their exported rowHashes!)
    const editedCsv = exportedCsv
      .replace('888803,Live Race Edit,P3278,4,401,', '888803,Live Race Edit,P3278,4,411,')
      .replace('888804,Live Race Delete,P3278,4,402,', '888804,Live Race Delete,P3278,4,412,');

    // 2) Run worker Dry-Run against real Java -> both 888803 & 888804 classified as TO_UPDATE
    const buf = Buffer.from(editedCsv, 'utf8');
    const readyP = waitForEvent(manager, null, (e) => e.payload?.state === 'awaiting_confirmation');
    const started = await manager.beginImport({
      ownerUsername: 'admin',
      ownerRole: 'ADMIN',
      accessToken: token,
      fileName: 'live-race.csv',
      fileSize: buf.length
    });
    await manager.appendChunk({
      jobId: started.jobId,
      ownerUsername: 'admin',
      seq: 0,
      data: buf,
      eof: true
    });
    const dryRunEv = await readyP;
    assert.equal(dryRunEv.payload.dryRunReport.summary.toUpdate, 2);

    // 3) NOW — between Dry-Run and Commit — 2nd admin edits 888803 and deletes 888804!
    const { isuId: _id3, ...s3Body } = s3;
    assert.equal((await apiJson('PUT', '/students/888803', token, { ...s3Body, room: 999 })).status, 200);
    assert.equal((await apiJson('DELETE', '/students/888804', token)).status, 204);

    // 4) Admin 1 commits -> Java's atomic If-Match MUST reject 888803 (412) and 888804 (404)!
    const doneP = waitForEvent(manager, started.jobId, (e) => e.type === 'import.done');
    await manager.commitImport({ jobId: started.jobId, ownerUsername: 'admin', policy: 'skip' });
    const doneEv = await doneP;

    assert.equal(doneEv.payload.state, 'completed_with_errors');
    assert.equal(doneEv.payload.summary.updated, 0);
    assert.equal(doneEv.payload.summary.conflicts, 2);
    assert.ok(doneEv.payload.conflicts.every((c) => c.type === 'RACE_CONFLICT'));

    // Verify 2nd admin's room 999 was NOT overwritten!
    const after3 = await apiJson('GET', '/students/888803', token);
    assert.equal(after3.data.room, 999);
    // Verify 888804 stayed deleted!
    const after4 = await apiJson('GET', '/students/888804', token);
    assert.equal(after4.status, 404);
  } finally {
    await manager.shutdown();
    for (const id of testIds) {
      await apiJson('DELETE', `/students/${id}`, token);
    }
    await rm(tmpDir, { recursive: true, force: true });
  }
});