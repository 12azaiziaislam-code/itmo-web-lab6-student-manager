import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createExportJob, ExportError } from '../csv/exportStream.js';
import { UTF8_BOM, CRLF } from '../csv/csvFormat.js';
import { computeRowHash } from '../csv/rowHash.js';

function makeStudent(index) {
  const isuId = String(100000 + index).padStart(6, '0');
  const notesVariants = [
    'Simple note',
    'Note, with comma',
    'Note; with semicolon',
    'Note with "quotes"',
    'Line 1\nLine 2 — кириллица',
    '=SUM(A1:A5)',
    null
  ];
  return {
    isuId,
    fullName: index % 2 === 0 ? `Иван Студент ${index}` : `Student Name ${index}`,
    group: `P${String(3000 + (index % 999)).padStart(4, '0')}`,
    dormitoryNumber: (index % 99) + 1,
    room: (index % 900) + 100,
    accommodationPeriod: '2025-09-01',
    isInternational: index % 3 === 0,
    notes: notesVariants[index % notesVariants.length]
  };
}

function createMockJavaFetch(dataset, options = {}) {
  const state = {
    calls: [],
    currentDataset: [...dataset]
  };

  async function fetchImpl(url, init = {}) {
    const parsed = new URL(url);
    const limit = Math.max(1, Math.min(Number(parsed.searchParams.get('limit') || 100), 100));
    const offset = Math.max(0, Number(parsed.searchParams.get('offset') || 0));
    const afterIsuId = parsed.searchParams.get('afterIsuId');
    const callIndex = state.calls.length;

    state.calls.push({ url, limit, offset, afterIsuId, auth: init.headers?.Authorization });

    if (options.onCall) {
      const override = await options.onCall({ callIndex, offset, limit, init, state });
      if (override) return override;
    }

    if (init.signal?.aborted) {
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const sorted = [...state.currentDataset].sort((a, b) => a.isuId.localeCompare(b.isuId));
    const filtered = afterIsuId ? sorted.filter((s) => s.isuId > afterIsuId) : sorted;
    const page = afterIsuId ? filtered.slice(0, limit) : filtered.slice(offset, offset + limit);

    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'X-Total-Count': String(sorted.length) }),
      async json() {
        return page;
      }
    };
  }

  return { fetchImpl, state };
}

function createCollectorSink(autoAckJobRef = null) {
  const chunks = [];
  return {
    chunks,
    async sendChunk(chunk) {
      chunks.push(chunk);
      if (autoAckJobRef?.current) {
        autoAckJobRef.current.ack(chunk.seq);
      }
    },
    getCsv() {
      return chunks.map((c) => c.data).join('');
    }
  };
}

for (const count of [0, 1, 100, 101, 250]) {
  test(`exports exactly ${count} rows with valid BOM, CRLF, SHA-256, and pagination`, async () => {
    const students = Array.from({ length: count }, (_, i) => makeStudent(i));
    const { fetchImpl, state } = createMockJavaFetch(students);
    const jobRef = { current: null };
    const sink = createCollectorSink(jobRef);

    const job = createExportJob({
      javaBaseUrl: 'http://backend:8080/api',
      getAccessToken: () => 'valid-jwt-token',
      delimiter: ',',
      includeBom: true,
      chunkSize: 2048,
      windowSize: 4,
      useAckWindow: true,
      sink,
      fetchImpl
    });
    jobRef.current = job;

    const result = await job.promise;
    const csv = sink.getCsv();

    assert.equal(result.totalRows, count);
    assert.ok(csv.startsWith(UTF8_BOM));
    assert.ok(csv.endsWith(CRLF));

    const expectedSha = createHash('sha256').update(csv, 'utf8').digest('hex');
    assert.equal(result.sha256, expectedSha);
    assert.equal(result.totalBytes, Buffer.byteLength(csv, 'utf8'));

    // Verify every student's isuId and rowHash appears in exported CSV
    for (const s of students) {
      assert.ok(csv.includes(s.isuId), `Missing isuId ${s.isuId}`);
      assert.ok(csv.includes(computeRowHash(s)), `Missing rowHash for ${s.isuId}`);
    }

    // Verify sequential seq numbering starting from 0
    sink.chunks.forEach((c, idx) => assert.equal(c.seq, idx));

    // Verify expected number of Java page calls (limit=100)
    const expectedPages = count === 0 ? 1 : Math.ceil(count / 100);
    assert.equal(state.calls.length, expectedPages);
    assert.equal(state.calls[0].auth, 'Bearer valid-jwt-token');
  });
}

test('slow sink proves REAL bounded backpressure: does not fetch next page while sink is busy', async () => {
  // 300 rows = 3 pages of 100 rows each
  const students = Array.from({ length: 300 }, (_, i) => makeStudent(i));
  const { fetchImpl, state } = createMockJavaFetch(students);

  const windowSize = 2;
  const chunkSize = 512; // ~3 rows per chunk -> page 1 alone produces ~30 chunks
  let releaseFirstHold;
  const firstHoldReached = new Promise((r) => {
    releaseFirstHold = r;
  });

  let pagesFetchedWhileBlocked = null;
  let maxRowsAheadOfSink = 0;
  let maxObservedInFlight = 0;
  let ackedRows = 0;
  const pendingAcks = [];

  const job = createExportJob({
    javaBaseUrl: 'http://backend:8080/api',
    getAccessToken: () => 'valid-jwt-token',
    pageSize: 100,
    chunkSize,
    windowSize,
    useAckWindow: true,
    ackTimeoutMs: 5000,
    fetchImpl,
    sink: {
      async sendChunk(chunk) {
        pendingAcks.push(chunk);
        const inFlight = pendingAcks.length;
        if (inFlight > maxObservedInFlight) maxObservedInFlight = inFlight;

        const fetchedRows = state.calls.length * 100;
        const ahead = fetchedRows - ackedRows;
        if (ahead > maxRowsAheadOfSink) maxRowsAheadOfSink = ahead;

        if (chunk.seq === 1) {
          // Hold window full (seq 0 & seq 1 unacked) for 80ms and inspect Java fetches
          await new Promise((r) => setTimeout(r, 80));
          pagesFetchedWhileBlocked = state.calls.length;
          releaseFirstHold();
        }

        // Slowly drain oldest unacked chunk on a micro-delay
        setTimeout(() => {
          const done = pendingAcks.shift();
          if (done) {
            ackedRows += done.rowsInChunk;
            job.ack(done.seq);
          }
        }, 2);
      }
    }
  });

  await firstHoldReached;
  assert.equal(
    pagesFetchedWhileBlocked,
    1,
    `Expected only 1 page fetched while sink window was full, got ${pagesFetchedWhileBlocked}`
  );

  const result = await job.promise;
  assert.equal(result.totalRows, 300);
  assert.ok(maxObservedInFlight <= windowSize, `In-flight ${maxObservedInFlight} exceeded window ${windowSize}`);
  assert.ok(result.maxInFlight <= windowSize);
  assert.ok(maxRowsAheadOfSink <= 120, `Buffered rows ahead of sink (${maxRowsAheadOfSink}) must stay bounded to ~1 page`);
});

test('transport bufferedAmount backpressure pauses upstream until drained', async () => {
  const students = Array.from({ length: 220 }, (_, i) => makeStudent(i));
  const { fetchImpl, state } = createMockJavaFetch(students);

  let fakeBuffered = 0;
  let drainCalls = 0;
  let pagesWhileDraining = null;

  const job = createExportJob({
    javaBaseUrl: 'http://backend:8080/api',
    getAccessToken: () => 'valid-jwt-token',
    pageSize: 100,
    chunkSize: 1024,
    useAckWindow: false,
    bufferedHighWaterMark: 2048,
    fetchImpl,
    sink: {
      getBufferedAmount: () => fakeBuffered,
      async waitForDrain() {
        drainCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        if (pagesWhileDraining === null) {
          pagesWhileDraining = state.calls.length;
        }
        fakeBuffered = 0;
      },
      async sendChunk(chunk) {
        fakeBuffered += chunk.byteLength;
      }
    }
  });

  const result = await job.promise;
  assert.equal(result.totalRows, 220);
  assert.ok(drainCalls >= 1, 'Expected waitForDrain to be invoked under bufferedAmount pressure');
  assert.equal(pagesWhileDraining, 1, 'Should still be on page 1 when first drain pause occurred');
});

test('abort / client disconnect midway stops upstream fetches and cleans up', async () => {
  const students = Array.from({ length: 500 }, (_, i) => makeStudent(i));
  const { fetchImpl, state } = createMockJavaFetch(students);
  const controller = new AbortController();
  let chunksReceived = 0;

  const job = createExportJob({
    javaBaseUrl: 'http://backend:8080/api',
    getAccessToken: () => 'valid-jwt-token',
    pageSize: 100,
    chunkSize: 512,
    windowSize: 2,
    useAckWindow: true,
    signal: controller.signal,
    fetchImpl,
    sink: {
      async sendChunk() {
        chunksReceived += 1;
        if (chunksReceived === 2) {
          // Simulate client WS disconnect while window is full
          controller.abort(new Error('WS closed'));
        }
      }
    }
  });

  await assert.rejects(
    job.promise,
    (err) => err instanceof ExportError && err.code === 'CANCELLED'
  );
  assert.equal(state.calls.length, 1, 'Must NOT fetch remaining pages after abort');
});

test('handles Java 401 midway, 403 forbidden, 5xx retry & exhaustion, and timeout', async () => {
  const students = Array.from({ length: 150 }, (_, i) => makeStudent(i));

  // 1) 401 on page 2
  {
    const { fetchImpl } = createMockJavaFetch(students, {
      onCall({ callIndex }) {
        if (callIndex === 1) return { ok: false, status: 401, headers: new Headers() };
      }
    });
    const job = createExportJob({
      javaBaseUrl: 'http://backend:8080/api',
      getAccessToken: () => 'expired-midway',
      sink: createCollectorSink(),
      fetchImpl
    });
    await assert.rejects(
      job.promise,
      (err) => err instanceof ExportError && err.code === 'TOKEN_EXPIRED' && err.status === 401
    );
  }

  // 2) 403 forbidden
  {
    const { fetchImpl } = createMockJavaFetch(students, {
      onCall() {
        return { ok: false, status: 403, headers: new Headers() };
      }
    });
    const job = createExportJob({
      javaBaseUrl: 'http://backend:8080/api',
      getAccessToken: () => 'bad-role',
      sink: createCollectorSink(),
      fetchImpl
    });
    await assert.rejects(
      job.promise,
      (err) => err instanceof ExportError && err.code === 'FORBIDDEN' && err.status === 403
    );
  }

  // 3) 503 transient failure -> recovers on retry
  {
    let failures = 0;
    const { fetchImpl } = createMockJavaFetch(students, {
      onCall({ callIndex }) {
        if (callIndex === 1 && failures === 0) {
          failures += 1;
          return { ok: false, status: 503, headers: new Headers() };
        }
      }
    });
    const job = createExportJob({
      javaBaseUrl: 'http://backend:8080/api',
      getAccessToken: () => 'ok',
      maxRetries: 2,
      retryBaseDelayMs: 5,
      sink: createCollectorSink(),
      fetchImpl
    });
    const res = await job.promise;
    assert.equal(res.totalRows, 150);
  }

  // 4) Persistent 500 -> exhausts retries -> UPSTREAM_UNAVAILABLE
  {
    const { fetchImpl } = createMockJavaFetch(students, {
      onCall() {
        return { ok: false, status: 500, headers: new Headers() };
      }
    });
    const job = createExportJob({
      javaBaseUrl: 'http://backend:8080/api',
      getAccessToken: () => 'ok',
      maxRetries: 1,
      retryBaseDelayMs: 5,
      sink: createCollectorSink(),
      fetchImpl
    });
    await assert.rejects(
      job.promise,
      (err) => err instanceof ExportError && err.code === 'UPSTREAM_UNAVAILABLE' && err.status === 500
    );
  }

  // 5) Request timeout
  {
    const { fetchImpl } = createMockJavaFetch(students, {
      onCall({ init }) {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const e = new Error('Timed out');
            e.name = 'AbortError';
            reject(e);
          });
        });
      }
    });
    const job = createExportJob({
      javaBaseUrl: 'http://backend:8080/api',
      getAccessToken: () => 'ok',
      requestTimeoutMs: 30,
      maxRetries: 0,
      sink: createCollectorSink(),
      fetchImpl
    });
    await assert.rejects(
      job.promise,
      (err) => err instanceof ExportError && err.code === 'UPSTREAM_TIMEOUT'
    );
  }
});

test('handles concurrent insertion and deletion during offset-paginated export without duplicates or skips', async () => {
  // Case A: Insert a new student with smaller isuId mid-export -> no duplicate emitted
  {
    const students = Array.from({ length: 12 }, (_, i) => makeStudent(i + 10)); // 100010..100021
    const { fetchImpl } = createMockJavaFetch(students, {
      onCall({ callIndex, state }) {
        if (callIndex === 1) {
          // Insert a student before already-exported range
          state.currentDataset.push(makeStudent(1)); // 100001
        }
      }
    });
    const sink = createCollectorSink();
    const job = createExportJob({
      javaBaseUrl: 'http://backend:8080/api',
      getAccessToken: () => 'ok',
      pageSize: 5,
      sink,
      fetchImpl
    });

    const result = await job.promise;
    const csv = sink.getCsv();
    assert.equal(result.dataChangedDuringExport, true);
    assert.equal(result.duplicatesSkipped, 1);
    assert.equal(result.totalRows, 12);
    // Every original student 100010..100021 appears exactly once
    for (const s of students) {
      const matches = csv.split(s.isuId).length - 1;
      assert.equal(matches, 1, `Expected isuId ${s.isuId} exactly once, got ${matches}`);
    }
  }

  // Case B: Delete an already-exported student mid-export -> rewind recovers shifted row (zero skips!)
  {
    const students = Array.from({ length: 12 }, (_, i) => makeStudent(i + 10)); // 100010..100021
    const { fetchImpl } = createMockJavaFetch(students, {
      onCall({ callIndex, state }) {
        if (callIndex === 1) {
          // Delete first student (100010) -> remaining rows shift left by 1
          state.currentDataset = state.currentDataset.filter((s) => s.isuId !== '100010');
        }
      }
    });
    const sink = createCollectorSink();
    const job = createExportJob({
      javaBaseUrl: 'http://backend:8080/api',
      getAccessToken: () => 'ok',
      pageSize: 5,
      sink,
      fetchImpl
    });

    const result = await job.promise;
    const csv = sink.getCsv();
    assert.equal(result.dataChangedDuringExport, true);
    assert.ok(result.rewindsPerformed >= 1, 'Expected rewind when totalCount shrank');
    assert.equal(result.totalRows, 12);
    // Row 100015 (which shifted into index 4) MUST NOT be skipped!
    assert.ok(csv.includes('100015'), 'Boundary row 100015 must not be skipped after earlier deletion');
    for (const s of students) {
      const matches = csv.split(s.isuId).length - 1;
      assert.equal(matches, 1, `Expected isuId ${s.isuId} exactly once, got ${matches}`);
    }
  }
});