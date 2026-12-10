import { CSV_COLUMNS, canonicalizeStudent, computeRowHash } from './rowHash.js';

export const UTF8_BOM = '\uFEFF';
export const CRLF = '\r\n';
export const SUPPORTED_DELIMITERS = Object.freeze([',', ';']);

// Bijective spreadsheet formula-injection guard:
// Any value starting with zero or more apostrophes followed by (=, +, -, @, \t, \r)
// gets one leading apostrophe added on export, and exactly one removed on import.
const FORMULA_ESCAPE_RE = /^'*[=+\-@\t\r]/;
const FORMULA_UNESCAPE_RE = /^'+[=+\-@\t\r]/;

export function assertValidDelimiter(delimiter) {
  if (!SUPPORTED_DELIMITERS.includes(delimiter)) {
    throw new RangeError(`Unsupported CSV delimiter "${delimiter}". Allowed: "," or ";"`);
  }
  return delimiter;
}

export function escapeFormulaCell(value) {
  const str = String(value);
  if (FORMULA_ESCAPE_RE.test(str)) {
    return `'${str}`;
  }
  return str;
}

export function unescapeFormulaCell(value) {
  const str = String(value);
  if (FORMULA_UNESCAPE_RE.test(str)) {
    return str.slice(1);
  }
  return str;
}

/**
 * Formats a single CSV cell according to RFC 4180 with optional reversible
 * formula-injection escaping.
 */
export function escapeCsvField(value, options = {}) {
  const { delimiter = ',', formulaGuard = true } = options;
  assertValidDelimiter(delimiter);

  if (value === null || value === undefined) {
    return '';
  }

  let str = String(value).replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  if (formulaGuard && str.length > 0) {
    str = escapeFormulaCell(str);
  }

  const mustQuote =
    str.includes(delimiter) ||
    str.includes('"') ||
    str.includes('\n') ||
    str.includes('\r');

  if (!mustQuote) {
    return str;
  }

  return `"${str.replaceAll('"', '""')}"`;
}

/**
 * Formats the CSV header line with optional UTF-8 BOM and CRLF terminator.
 */
export function formatCsvHeader(options = {}) {
  const { delimiter = ',', includeBom = true } = options;
  assertValidDelimiter(delimiter);

  const headerLine = CSV_COLUMNS.join(delimiter) + CRLF;
  return includeBom ? UTF8_BOM + headerLine : headerLine;
}

/**
 * Formats a student object as a single RFC 4180 CSV line ending in CRLF,
 * including the canonical SHA-256 rowHash computed from raw unescaped values.
 */
export function formatStudentCsvRow(student, options = {}) {
  const { delimiter = ',', formulaGuard = true } = options;
  assertValidDelimiter(delimiter);

  const [
    isuId,
    fullName,
    group,
    dormitoryNumber,
    room,
    accommodationPeriod,
    isInternational,
    notes
  ] = canonicalizeStudent(student);

  const rowHash = computeRowHash(student);

  const fields = [
    isuId,
    fullName,
    group,
    String(dormitoryNumber),
    String(room),
    accommodationPeriod,
    isInternational ? 'true' : 'false',
    notes,
    rowHash
  ];

  const escaped = fields.map((field, index) => {
    // Numeric/boolean/hash columns never trigger formulas, but running the same
    // helper on text columns (and quoting if needed) keeps formatting uniform.
    const applyGuard = formulaGuard && (index === 1 || index === 7);
    return escapeCsvField(field, { delimiter, formulaGuard: applyGuard });
  });

  return escaped.join(delimiter) + CRLF;
}

/**
 * Splits a string into valid UTF-8 chunks whose UTF-8 byte length never exceeds
 * maxBytes, without ever breaking multi-byte UTF-8 code points or surrogate pairs.
 */
export function splitUtf8ByMaxBytes(text, maxBytes) {
  if (!Number.isInteger(maxBytes) || maxBytes < 4) {
    throw new RangeError('maxBytes must be an integer >= 4');
  }
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return [text];
  }

  const parts = [];
  let current = '';
  let currentBytes = 0;

  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (currentBytes + chBytes > maxBytes) {
      parts.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }

  if (current.length > 0) {
    parts.push(current);
  }

  return parts;
}