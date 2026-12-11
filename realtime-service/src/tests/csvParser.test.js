import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CsvParseError, createCsvParserTransform } from '../csv/csvParser.js';
import { validateStudentRecord } from '../csv/studentValidator.js';
import { formatCsvHeader, formatStudentCsvRow } from '../csv/csvFormat.js';
import { computeRowHash } from '../csv/rowHash.js';

function sliceBufferIntoChunks(buf, chunkSize) {
  const chunks = [];
  for (let i = 0; i < buf.length; i += chunkSize) {
    chunks.push(buf.subarray(i, i + chunkSize));
  }
  return chunks;
}

async function parseChunks(chunks, parserOptions = {}) {
  const parser = createCsvParserTransform(parserOptions);
  const rows = [];
  let headerMeta = null;
  parser.on('headers', (meta) => {
    headerMeta = meta;
  });

  await pipeline(
    Readable.from(chunks),
    parser,
    async function (source) {
      for await (const row of source) {
        rows.push(row);
      }
    }
  );

  return { rows, headerMeta };
}

test('split-chunk parsing: 1-byte and 5-byte Buffer chunks split BOM, Cyrillic, quotes, and multiline CRLF cleanly', async () => {
  const students = [
    {
      isuId: '470449',
      fullName: 'Ярослав Петров-Иванов',
      group: 'P3278',
      dormitoryNumber: 8,
      room: 314,
      accommodationPeriod: '2025-09-01',
      isInternational: true,
      notes: 'Строка 1, "кавычки";\nСтрока 2 — Яблоко\nСтрока 3'
    },
    {
      isuId: '365412',
      fullName: 'Мария Сидорова',
      group: 'M3301',
      dormitoryNumber: 12,
      room: 501,
      accommodationPeriod: '2026-02-15',
      isInternational: false,
      notes: '=SUM(A1:A5)'
    },
    {
      isuId: '378945',
      fullName: 'Alexey Smirnov',
      group: 'K3120',
      dormitoryNumber: 1,
      room: 10,
      accommodationPeriod: '2025-05-20',
      isInternational: false,
      notes: null
    }
  ];

  for (const delimiter of [',', ';']) {
    const csv =
      formatCsvHeader({ delimiter, includeBom: true }) +
      students.map((s) => formatStudentCsvRow(s, { delimiter, formulaGuard: true })).join('');
    const buf = Buffer.from(csv, 'utf8');

    for (const chunkSize of [1, 2, 5]) {
      const { rows, headerMeta } = await parseChunks(sliceBufferIntoChunks(buf, chunkSize), {
        delimiter: 'auto'
      });

      assert.equal(headerMeta.delimiter, delimiter);
      assert.equal(headerMeta.hasRowHash, true);
      assert.equal(rows.length, 3);

      // Verify exact 1-based line numbers accounting for the 3-line multiline notes in row 1:
      // Header = line 1, Row 1 = line 2 (occupies lines 2, 3, 4), Row 2 = line 5, Row 3 = line 6
      assert.equal(rows[0].lineNumber, 2);
      assert.equal(rows[1].lineNumber, 5);
      assert.equal(rows[2].lineNumber, 6);

      // Verify exact round-trip including Cyrillic, quotes, multiline notes, formula unescaping, and rowHash
      rows.forEach((row, idx) => {
        assert.equal(row.parseError, null);
        const v = validateStudentRecord(row.record);
        assert.equal(v.valid, true, JSON.stringify(v.errors));
        assert.deepEqual(v.student, students[idx]);
        assert.equal(v.csvRowHash, computeRowHash(students[idx]));
        assert.equal(v.computedRowHash, v.csvRowHash);
      });
    }
  }
});

test('bad UTF-8 encoding is rejected deterministically (invalid byte & truncated sequence at EOF)', async () => {
  // Invalid UTF-8 bytes 0xFF 0xFE mid-stream
  const badMid = Buffer.concat([
    Buffer.from('isuId,fullName,group,dormitoryNumber,room,accommodationPeriod,isInternational,notes\r\n', 'utf8'),
    Buffer.from('123456,', 'utf8'),
    Buffer.from([0xff, 0xfe]),
    Buffer.from(',P3278,1,1,2025-09-01,false,\r\n', 'utf8')
  ]);

  await assert.rejects(
    parseChunks(sliceBufferIntoChunks(badMid, 7)),
    (err) => err instanceof CsvParseError && err.code === 'INVALID_ENCODING'
  );

  // Truncated 2-byte Cyrillic character (0xD0 without trailing byte) at EOF
  const truncatedEof = Buffer.concat([
    Buffer.from('isuId,fullName,group,dormitoryNumber,room,accommodationPeriod,isInternational,notes\r\n123456,', 'utf8'),
    Buffer.from([0xd0])
  ]);

  await assert.rejects(
    parseChunks([truncatedEof]),
    (err) => err instanceof CsvParseError && err.code === 'INVALID_ENCODING'
  );
});

test('huge field triggers FIELD_TOO_LARGE with exact line number and bounded memory', async () => {
  const header = 'isuId,fullName,group,dormitoryNumber,room,accommodationPeriod,isInternational,notes\r\n';
  const okRow = '111111,Ivan Ivanov,P3278,1,10,2025-09-01,false,ok\r\n';
  const hugeRow = `222222,Maria,P3278,1,11,2025-09-01,false,"${'A'.repeat(5000)}"\r\n`;

  const buf = Buffer.from(header + okRow + hugeRow, 'utf8');

  await assert.rejects(
    parseChunks(sliceBufferIntoChunks(buf, 128), { maxFieldLength: 512 }),
    (err) => err instanceof CsvParseError && err.code === 'FIELD_TOO_LARGE' && err.lineNumber === 3
  );
});

test('header validation rejects missing columns, unknown headers, duplicate headers, and unclosed quotes', async () => {
  // Missing required column (notes missing)
  await assert.rejects(
    parseChunks([Buffer.from('isuId,fullName,group,dormitoryNumber,room,accommodationPeriod,isInternational\r\n')]),
    (err) => err instanceof CsvParseError && err.code === 'MISSING_HEADERS' && err.details.missing.includes('notes')
  );

  // Unknown header
  await assert.rejects(
    parseChunks([Buffer.from('isuId,fullName,group,dormitoryNumber,room,accommodationPeriod,isInternational,notes,hackerCol\r\n')]),
    (err) => err instanceof CsvParseError && err.code === 'UNKNOWN_HEADER' && err.details.header === 'hackerCol'
  );

  // Duplicate header
  await assert.rejects(
    parseChunks([Buffer.from('isuId,fullName,group,dormitoryNumber,room,accommodationPeriod,isInternational,notes,notes\r\n')]),
    (err) => err instanceof CsvParseError && err.code === 'DUPLICATE_HEADER' && err.details.header === 'notes'
  );

  // Unclosed quote at EOF
  await assert.rejects(
    parseChunks([
      Buffer.from(
        'isuId,fullName,group,dormitoryNumber,room,accommodationPeriod,isInternational,notes\r\n' +
          '123456,Ivan,P3278,1,10,2025-09-01,false,"unclosed note'
      )
    ]),
    (err) => err instanceof CsvParseError && err.code === 'UNCLOSED_QUOTE' && err.lineNumber === 2
  );
});

test('row with column count mismatch emits parseError with lineNumber instead of crashing stream', async () => {
  const csv =
    'isuId,fullName,group,dormitoryNumber,room,accommodationPeriod,isInternational,notes\r\n' +
    '123456,OnlyThreeCols,P3278\r\n' +
    '654321,Valid Student,P3278,2,202,2025-09-01,true,ok\r\n';

  const { rows } = await parseChunks([Buffer.from(csv, 'utf8')]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].lineNumber, 2);
  assert.equal(rows[0].parseError.code, 'COLUMN_COUNT_MISMATCH');
  assert.equal(rows[1].lineNumber, 3);
  assert.equal(rows[1].parseError, null);
});

test('validateStudentRecord mirrors Java DTO rules and explicitly enforces/toggles frontend-only rules', () => {
  // Valid with frontend rules (lowercase group auto-uppercased, Cyrillic fullName, valid date range)
  const ok = validateStudentRecord({
    isuId: '470449',
    fullName: 'Иван Петров-Сидоров',
    group: 'p3278',
    dormitoryNumber: '8',
    room: '314',
    accommodationPeriod: '2025-09-01',
    isInternational: 'TRUE',
    notes: '  note  '
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.student.group, 'P3278');
  assert.equal(ok.student.isInternational, true);
  assert.equal(ok.student.notes, 'note');

  // Java DTO failures: bad isuId, impossible calendar date 2025-02-30, out-of-range dorm/room, notes > 150
  const badDto = validateStudentRecord({
    isuId: '12345',
    fullName: 'Ivan',
    group: 'BAD',
    dormitoryNumber: '100',
    room: '0',
    accommodationPeriod: '2025-02-30',
    isInternational: 'maybe',
    notes: 'x'.repeat(151),
    rowHash: 'not-a-sha256'
  });
  assert.equal(badDto.valid, false);
  const badFields = new Set(badDto.errors.map((e) => e.field));
  for (const f of ['isuId', 'group', 'dormitoryNumber', 'room', 'accommodationPeriod', 'isInternational', 'notes', 'rowHash']) {
    assert.ok(badFields.has(f), `Expected validation error on ${f}`);
  }

  // Frontend-only rules: digits in fullName and date before 2020 rejected by default, allowed when applyFrontendRules=false
  const frontendEdge = {
    isuId: '470449',
    fullName: 'Ivan 123',
    group: 'P3278',
    dormitoryNumber: '8',
    room: '314',
    accommodationPeriod: '2019-12-31',
    isInternational: 'false',
    notes: ''
  };
  const strictRes = validateStudentRecord(frontendEdge, { applyFrontendRules: true });
  assert.equal(strictRes.valid, false);
  assert.ok(strictRes.errors.some((e) => e.field === 'fullName'));
  assert.ok(strictRes.errors.some((e) => e.field === 'accommodationPeriod'));

  const javaOnlyRes = validateStudentRecord(frontendEdge, { applyFrontendRules: false });
  assert.equal(javaOnlyRes.valid, true);
});