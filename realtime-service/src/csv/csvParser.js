import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { CSV_COLUMNS } from './rowHash.js';
import { SUPPORTED_DELIMITERS, unescapeFormulaCell } from './csvFormat.js';

export const REQUIRED_HEADERS = Object.freeze(CSV_COLUMNS.filter((c) => c !== 'rowHash'));
export const ALLOWED_HEADERS = Object.freeze([...CSV_COLUMNS]);
export const DEFAULT_MAX_FIELD_LENGTH = 4096;
export const DEFAULT_MAX_HEADER_LINE_LENGTH = 4096;

export class CsvParseError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'CsvParseError';
    this.code = code;
    this.lineNumber = options.lineNumber ?? null;
    this.details = options.details ?? null;
  }
}

function detectDelimiterFromHeaderLine(headerLine) {
  const clean = headerLine.startsWith('\uFEFF') ? headerLine.slice(1) : headerLine;
  let inQuotes = false;
  let commas = 0;
  let semicolons = 0;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === '"') {
      if (inQuotes && clean[i + 1] === '"') {
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (!inQuotes) {
      if (ch === ',') commas += 1;
      else if (ch === ';') semicolons += 1;
    }
  }

  return semicolons > commas ? ';' : ',';
}

function validateHeaders(rawFields, lineNumber) {
  const headers = rawFields.map((h) => String(h).trim());

  if (headers.length === 0 || (headers.length === 1 && headers[0] === '')) {
    throw new CsvParseError('EMPTY_FILE', 'CSV header row is empty', { lineNumber });
  }

  const seen = new Set();
  for (const header of headers) {
    if (!header) {
      throw new CsvParseError('INVALID_HEADER', 'CSV contains an empty column header', {
        lineNumber
      });
    }
    if (seen.has(header)) {
      throw new CsvParseError('DUPLICATE_HEADER', `Duplicate CSV header "${header}"`, {
        lineNumber,
        details: { header }
      });
    }
    seen.add(header);

    if (!ALLOWED_HEADERS.includes(header)) {
      throw new CsvParseError('UNKNOWN_HEADER', `Unknown CSV header "${header}"`, {
        lineNumber,
        details: { header, allowed: ALLOWED_HEADERS }
      });
    }
  }

  const missing = REQUIRED_HEADERS.filter((req) => !seen.has(req));
  if (missing.length > 0) {
    throw new CsvParseError(
      'MISSING_HEADERS',
      `Missing required CSV column(s): ${missing.join(', ')}`,
      { lineNumber, details: { missing } }
    );
  }

  return headers;
}

/**
 * Streaming RFC 4180 CSV parser as a Node.js Transform stream using StringDecoder.
 * - Accepts Buffer or UTF-8 string chunks (split arbitrarily across quotes, CRLF, or multi-byte UTF-8)
 * - Rejects invalid UTF-8 byte sequences (INVALID_ENCODING)
 * - Enforces maxFieldLength (FIELD_TOO_LARGE)
 * - Auto-detects "," vs ";" delimiter from header line when delimiter === "auto"
 * - Validates required/unknown/duplicate headers and emits 1-based lineNumber per row
 */
export class CsvParserTransform extends Transform {
  constructor(options = {}) {
    super({
      writableObjectMode: false,
      readableObjectMode: true,
      highWaterMark: options.highWaterMark ?? 16
    });

    const requestedDelimiter = options.delimiter ?? 'auto';
    if (requestedDelimiter !== 'auto' && !SUPPORTED_DELIMITERS.includes(requestedDelimiter)) {
      throw new CsvParseError(
        'INVALID_DELIMITER',
        `Unsupported delimiter "${requestedDelimiter}". Allowed: "auto", ",", ";"`
      );
    }

    this.requestedDelimiter = requestedDelimiter;
    this.delimiter = requestedDelimiter === 'auto' ? null : requestedDelimiter;
    this.maxFieldLength = options.maxFieldLength ?? DEFAULT_MAX_FIELD_LENGTH;
    this.maxHeaderLineLength = options.maxHeaderLineLength ?? DEFAULT_MAX_HEADER_LINE_LENGTH;
    this.unescapeFormulas = options.unescapeFormulas ?? true;

    this.decoder = new StringDecoder('utf8');
    this.utf8Validator = new TextDecoder('utf-8', { fatal: true });

    this.detectingHeader = this.delimiter === null;
    this.headerProbe = '';
    this.headerProbeInQuotes = false;
    this.headerProbePendingCR = false;

    this.started = false;
    this.headers = null;
    this.hasRowHash = false;

    // RFC 4180 state machine
    this.state = 'START_FIELD'; // START_FIELD | UNQUOTED | QUOTED | AFTER_QUOTE
    this.currentField = '';
    this.currentFieldQuoted = false;
    this.currentRow = [];
    this.rowHasContent = false;
    this.currentLine = 1;
    this.rowStartLine = 1;
    this.pendingCR = false;
  }

  _transform(chunk, _encoding, callback) {
    try {
      let text;
      if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
        try {
          this.utf8Validator.decode(chunk, { stream: true });
        } catch (err) {
          throw new CsvParseError('INVALID_ENCODING', 'Input contains invalid UTF-8 byte sequence', {
            lineNumber: this.currentLine,
            cause: err
          });
        }
        text = this.decoder.write(chunk);
      } else {
        text = String(chunk);
      }

      if (text.length > 0) {
        this._ingestText(text);
      }
      callback();
    } catch (err) {
      callback(err);
    }
  }

  _flush(callback) {
    try {
      try {
        this.utf8Validator.decode();
      } catch (err) {
        throw new CsvParseError(
          'INVALID_ENCODING',
          'Input ends with truncated or invalid UTF-8 byte sequence',
          { lineNumber: this.currentLine, cause: err }
        );
      }

      const tail = this.decoder.end();
      if (tail.length > 0) {
        this._ingestText(tail);
      }

      if (this.detectingHeader) {
        if (this.headerProbe.length === 0) {
          throw new CsvParseError('EMPTY_FILE', 'CSV file is empty', { lineNumber: 1 });
        }
        this.delimiter = detectDelimiterFromHeaderLine(this.headerProbe);
        this.detectingHeader = false;
        const buffered = this.headerProbe;
        this.headerProbe = '';
        this._feedStateMachine(buffered);
      }

      if (this.state === 'QUOTED') {
        throw new CsvParseError('UNCLOSED_QUOTE', `Unclosed quoted field starting at line ${this.rowStartLine}`, {
          lineNumber: this.rowStartLine
        });
      }

      if (this.pendingCR) {
        this.pendingCR = false;
        this._finishRow();
      } else if (this.rowHasContent) {
        this._finishField();
        this._finishRow();
      }

      if (!this.headers) {
        throw new CsvParseError('EMPTY_FILE', 'CSV file is empty', { lineNumber: 1 });
      }

      callback();
    } catch (err) {
      callback(err);
    }
  }

  _ingestText(text) {
    if (!this.detectingHeader) {
      this._feedStateMachine(text);
      return;
    }

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];

      if (this.headerProbePendingCR) {
        this.headerProbePendingCR = false;
        if (ch === '\n') {
          this.headerProbe += ch;
          this._completeHeaderDetection(text.slice(i + 1));
          return;
        }
        // Standalone CR ended the header line; re-process current char after detection
        this._completeHeaderDetection(text.slice(i));
        return;
      }

      this.headerProbe += ch;
      if (this.headerProbe.length > this.maxHeaderLineLength) {
        throw new CsvParseError(
          'FIELD_TOO_LARGE',
          `CSV header line exceeds maximum length of ${this.maxHeaderLineLength} characters`,
          { lineNumber: 1 }
        );
      }

      if (ch === '"') {
        this.headerProbeInQuotes = !this.headerProbeInQuotes;
      } else if (!this.headerProbeInQuotes && ch === '\n') {
        this._completeHeaderDetection(text.slice(i + 1));
        return;
      } else if (!this.headerProbeInQuotes && ch === '\r') {
        this.headerProbePendingCR = true;
      }
    }
  }

  _completeHeaderDetection(remainder) {
    this.delimiter = detectDelimiterFromHeaderLine(this.headerProbe);
    this.detectingHeader = false;
    const buffered = this.headerProbe;
    this.headerProbe = '';
    this._feedStateMachine(buffered);
    if (remainder.length > 0) {
      this._feedStateMachine(remainder);
    }
  }

  _appendFieldChar(ch) {
    if (this.currentField.length + ch.length > this.maxFieldLength) {
      throw new CsvParseError(
        'FIELD_TOO_LARGE',
        `CSV field at line ${this.rowStartLine} exceeds maximum length of ${this.maxFieldLength} characters`,
        { lineNumber: this.rowStartLine, details: { maxFieldLength: this.maxFieldLength } }
      );
    }
    this.currentField += ch;
  }

  _finishField() {
    this.currentRow.push({
      value: this.currentField,
      quoted: this.currentFieldQuoted
    });
    this.currentField = '';
    this.currentFieldQuoted = false;
    this.state = 'START_FIELD';
  }

  _finishRow() {
    const rawRow = this.currentRow;
    const lineNumber = this.rowStartLine;
    this.currentRow = [];
    this.rowHasContent = false;
    this.state = 'START_FIELD';
    this.currentLine += 1;

    // Ignore blank unquoted lines (e.g., extra trailing CRLF)
    if (rawRow.length === 0 || (rawRow.length === 1 && !rawRow[0].quoted && rawRow[0].value === '')) {
      return;
    }

    const values = rawRow.map((cell) => cell.value);

    if (!this.headers) {
      this.headers = validateHeaders(values, lineNumber);
      this.hasRowHash = this.headers.includes('rowHash');
      this.emit('headers', {
        headers: this.headers,
        delimiter: this.delimiter,
        hasRowHash: this.hasRowHash
      });
      return;
    }

    if (values.length !== this.headers.length) {
      this.push({
        lineNumber,
        record: null,
        rawFields: values,
        parseError: {
          code: 'COLUMN_COUNT_MISMATCH',
          message: `Expected ${this.headers.length} columns but found ${values.length} at line ${lineNumber}`
        }
      });
      return;
    }

    const record = {};
    for (let i = 0; i < this.headers.length; i += 1) {
      const col = this.headers[i];
      let val = values[i];
      if (this.unescapeFormulas && (col === 'fullName' || col === 'notes')) {
        val = unescapeFormulaCell(val);
      }
      record[col] = val;
    }

    this.push({
      lineNumber,
      record,
      rawFields: values,
      parseError: null
    });
  }

  _feedStateMachine(text) {
    let i = 0;

    if (!this.started) {
      this.started = true;
      if (text.startsWith('\uFEFF')) {
        i = 1;
      }
    }

    for (; i < text.length; i += 1) {
      const ch = text[i];

      if (this.pendingCR) {
        this.pendingCR = false;
        if (this.state === 'QUOTED') {
          this._appendFieldChar('\n');
          this.currentLine += 1;
          if (ch === '\n') {
            continue;
          }
          // Fall through to process ch
        } else {
          this._finishRow();
          if (ch === '\n') {
            continue;
          }
          // Fall through to process ch on the new line
        }
      }

      if (this.state === 'START_FIELD') {
        if (!this.rowHasContent) {
          this.rowStartLine = this.currentLine;
        }

        if (ch === '"') {
          this.rowHasContent = true;
          this.currentFieldQuoted = true;
          this.state = 'QUOTED';
        } else if (ch === this.delimiter) {
          this.rowHasContent = true;
          this._finishField();
        } else if (ch === '\r') {
          if (this.rowHasContent) {
            this._finishField();
          }
          this.pendingCR = true;
        } else if (ch === '\n') {
          if (this.rowHasContent) {
            this._finishField();
          }
          this._finishRow();
        } else {
          this.rowHasContent = true;
          this.state = 'UNQUOTED';
          this._appendFieldChar(ch);
        }
      } else if (this.state === 'UNQUOTED') {
        if (ch === this.delimiter) {
          this._finishField();
        } else if (ch === '\r') {
          this._finishField();
          this.pendingCR = true;
        } else if (ch === '\n') {
          this._finishField();
          this._finishRow();
        } else if (ch === '"') {
          throw new CsvParseError(
            'INVALID_QUOTE',
            `Unexpected quote inside unquoted field at line ${this.rowStartLine}`,
            { lineNumber: this.rowStartLine }
          );
        } else {
          this._appendFieldChar(ch);
        }
      } else if (this.state === 'QUOTED') {
        if (ch === '"') {
          this.state = 'AFTER_QUOTE';
        } else if (ch === '\r') {
          this.pendingCR = true;
        } else if (ch === '\n') {
          this._appendFieldChar('\n');
          this.currentLine += 1;
        } else {
          this._appendFieldChar(ch);
        }
      } else if (this.state === 'AFTER_QUOTE') {
        if (ch === '"') {
          this._appendFieldChar('"');
          this.state = 'QUOTED';
        } else if (ch === this.delimiter) {
          this._finishField();
        } else if (ch === '\r') {
          this._finishField();
          this.pendingCR = true;
        } else if (ch === '\n') {
          this._finishField();
          this._finishRow();
        } else {
          throw new CsvParseError(
            'INVALID_QUOTE',
            `Unexpected character "${ch}" after closing quote at line ${this.rowStartLine}`,
            { lineNumber: this.rowStartLine }
          );
        }
      }
    }
  }
}

export function createCsvParserTransform(options = {}) {
  return new CsvParserTransform(options);
}