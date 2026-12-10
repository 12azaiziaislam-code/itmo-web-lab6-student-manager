import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CRLF,
  UTF8_BOM,
  escapeCsvField,
  escapeFormulaCell,
  formatCsvHeader,
  formatStudentCsvRow,
  splitUtf8ByMaxBytes,
  unescapeFormulaCell
} from '../csv/csvFormat.js';
import { CSV_COLUMNS, computeRowHash } from '../csv/rowHash.js';

const sampleStudent = {
  isuId: '470449',
  fullName: 'Иван Петров-Сидоров',
  group: 'p3278',
  dormitoryNumber: 8,
  room: 314,
  accommodationPeriod: '2025-09-01',
  isInternational: true,
  notes: 'Line 1, with "quotes";\r\nLine 2 — кириллица'
};

test('formatCsvHeader emits UTF-8 BOM, canonical columns, and CRLF', () => {
  const header = formatCsvHeader({ delimiter: ',', includeBom: true });
  assert.ok(header.startsWith(UTF8_BOM));
  assert.ok(header.endsWith(CRLF));
  assert.equal(header.slice(1, -2), CSV_COLUMNS.join(','));

  const semiNoBom = formatCsvHeader({ delimiter: ';', includeBom: false });
  assert.ok(!semiNoBom.startsWith(UTF8_BOM));
  assert.equal(semiNoBom.slice(0, -2), CSV_COLUMNS.join(';'));
});

test('escapeCsvField handles commas, semicolons, quotes, newlines, and Cyrillic', () => {
  assert.equal(escapeCsvField('Plain text'), 'Plain text');
  assert.equal(escapeCsvField('a,b', { delimiter: ',' }), '"a,b"');
  assert.equal(escapeCsvField('a;b', { delimiter: ',' }), 'a;b');
  assert.equal(escapeCsvField('a;b', { delimiter: ';' }), '"a;b"');
  assert.equal(escapeCsvField('He said "Привет"'), '"He said ""Привет"""');
  assert.equal(escapeCsvField('Line1\r\nLine2'), '"Line1\nLine2"');
  assert.equal(escapeCsvField(null), '');
});

test('formula-injection escaping is 100% bijectively reversible for import', () => {
  const cases = [
    '=SUM(A1:A10)',
    '+1+2',
    '-100',
    '@cmd',
    '\tindented',
    '\rcarriage',
    "'=alreadyPrefixed",
    "''=doublePrefixed",
    "'normalQuoteStart",
    'Normal note with = inside',
    'Кириллица без триггера'
  ];

  for (const input of cases) {
    const escaped = escapeFormulaCell(input);
    // Dangerous inputs must always start with a single quote so Excel won't execute them
    if (/^[=+\-@\t\r]/.test(input)) {
      assert.ok(escaped.startsWith("'"), `Expected formula guard for: ${JSON.stringify(input)}`);
    }
    // Import must recover the exact original string for every case
    assert.equal(unescapeFormulaCell(escaped), input, `Failed round-trip for: ${JSON.stringify(input)}`);
  }
});

test('computeRowHash is deterministic and computed over raw unescaped canonical fields', () => {
  const s1 = { ...sampleStudent, notes: '=2+2' };
  const s2 = {
    isuId: ' 470449 ',
    fullName: 'Иван Петров-Сидоров',
    studentGroup: 'P3278',
    dormitoryNumber: '8',
    room: 314,
    accommodationPeriod: '2025-09-01',
    isInternational: 1,
    notes: '=2+2'
  };

  const h1 = computeRowHash(s1);
  const h2 = computeRowHash(s2);
  assert.equal(h1.length, 64);
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.equal(h1, h2);

  const csvRow = formatStudentCsvRow(s1, { delimiter: ',', formulaGuard: true });
  assert.ok(csvRow.endsWith(CRLF));
  assert.ok(csvRow.includes("'=2+2"), 'Exported CSV must escape formula trigger');
  assert.ok(csvRow.includes(`,${h1}${CRLF}`), 'rowHash must be computed from raw unescaped notes');
});

test('formatStudentCsvRow quotes multiline Cyrillic notes and supports semicolon delimiter', () => {
  const row = formatStudentCsvRow(sampleStudent, { delimiter: ';' });
  assert.ok(row.includes('470449;Иван Петров-Сидоров;P3278;8;314;2025-09-01;true;'));
  assert.ok(row.includes('"Line 1, with ""quotes"";\nLine 2 — кириллица"'));
  assert.ok(row.endsWith(CRLF));
});

test('splitUtf8ByMaxBytes never breaks multi-byte Cyrillic UTF-8 characters', () => {
  const text = 'ЯЯЯЯЯПриветМир';
  const parts = splitUtf8ByMaxBytes(text, 5);
  assert.equal(parts.join(''), text);
  for (const part of parts) {
    assert.ok(Buffer.byteLength(part, 'utf8') <= 5);
    assert.ok(!part.includes('\uFFFD'));
  }
});