export const CSV_COLUMNS = [
  'isuId',
  'fullName',
  'group',
  'dormitoryNumber',
  'room',
  'accommodationPeriod',
  'isInternational',
  'notes'
];

export const REQUIRED_COLUMNS = [
  'isuId',
  'fullName',
  'group',
  'dormitoryNumber',
  'room',
  'accommodationPeriod'
];

export function escapeCsvValue(value, delimiter = ',') {
  if (value === null || value === undefined) {
    return '';
  }

  const str = String(value);
  if (
    str.includes(delimiter) ||
    str.includes('"') ||
    str.includes('\n') ||
    str.includes('\r')
  ) {
    return `"${str.replace(/"/g, '""')}"`;
  }

  return str;
}

export function formatCsvHeader(delimiter = ',') {
  return '\uFEFF' + CSV_COLUMNS.join(delimiter) + '\r\n';
}

export function formatCsvRow(student, delimiter = ',') {
  const values = [
    student.isuId ?? '',
    student.fullName ?? '',
    student.group ?? student.studentGroup ?? '',
    student.dormitoryNumber ?? '',
    student.room ?? '',
    student.accommodationPeriod ?? '',
    student.isInternational ? 'true' : 'false',
    student.notes ?? ''
  ];

  return values.map((v) => escapeCsvValue(v, delimiter)).join(delimiter) + '\r\n';
}

function detectDelimiter(text) {
  let inQuotes = false;
  let commas = 0;
  let semicolons = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (!inQuotes) {
      if (ch === '\n' || ch === '\r') break;
      if (ch === ',') commas += 1;
      if (ch === ';') semicolons += 1;
    }
  }

  return semicolons > commas ? ';' : ',';
}

export function parseCsvText(rawText) {
  const text = String(rawText ?? '').replace(/^\uFEFF/, '');
  const delimiter = detectDelimiter(text);

  const parsedRows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let lineNumber = 1;
  let rowStartLine = 1;
  let hasData = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\r' && text[i + 1] === '\n') {
          field += '\n';
          lineNumber += 1;
          i += 1;
        } else if (ch === '\n' || ch === '\r') {
          field += '\n';
          lineNumber += 1;
        } else {
          field += ch;
        }
      }
      continue;
    }

    if (!hasData && ch !== '\r' && ch !== '\n') {
      rowStartLine = lineNumber;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      hasData = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
      hasData = true;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') {
        i += 1;
      }
      if (hasData || row.length > 0) {
        row.push(field);
        parsedRows.push({ lineNumber: rowStartLine, values: row });
      }
      row = [];
      field = '';
      hasData = false;
      lineNumber += 1;
    } else {
      field += ch;
      hasData = true;
    }
  }

  if (inQuotes) {
    throw new Error(`Unclosed quoted field starting at line ${rowStartLine}`);
  }

  if (hasData || row.length > 0) {
    row.push(field);
    parsedRows.push({ lineNumber: rowStartLine, values: row });
  }

  if (parsedRows.length === 0) {
    return { headers: [], rows: [] };
  }

  const headers = parsedRows[0].values.map((h) => h.trim());
  const rows = parsedRows.slice(1);
  return { headers, rows };
}

function isValidDate(str) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export function validateStudentRow(record) {
  const errors = [];

  const isuId = String(record.isuId ?? '').trim();
  if (!/^\d{6}$/.test(isuId)) {
    errors.push('isuId must be 6 digits');
  }

  const fullName = String(record.fullName ?? '').trim();
  if (!fullName || fullName.length > 50 || !/^[A-Za-zА-Яа-яЁё\s-]+$/.test(fullName)) {
    errors.push('fullName must be 1-50 letters, spaces, or hyphens');
  }

  const group = String(record.group ?? '').trim().toUpperCase();
  if (!/^[A-Z]\d{4}$/.test(group)) {
    errors.push('group must match format like P3278');
  }

  const rawDorm = String(record.dormitoryNumber ?? '').trim();
  const dormitoryNumber = /^\d+$/.test(rawDorm) ? Number(rawDorm) : NaN;
  if (!Number.isInteger(dormitoryNumber) || dormitoryNumber < 1 || dormitoryNumber > 99) {
    errors.push('dormitoryNumber must be an integer 1-99');
  }

  const rawRoom = String(record.room ?? '').trim();
  const room = /^\d+$/.test(rawRoom) ? Number(rawRoom) : NaN;
  if (!Number.isInteger(room) || room < 1 || room > 9999) {
    errors.push('room must be an integer 1-9999');
  }

  const accommodationPeriod = String(record.accommodationPeriod ?? '').trim();
  if (!isValidDate(accommodationPeriod)) {
    errors.push('accommodationPeriod must be a valid YYYY-MM-DD date');
  }

  const rawIntl = String(record.isInternational ?? '').trim().toLowerCase();
  let isInternational = false;
  if (rawIntl === '' || rawIntl === 'false') {
    isInternational = false;
  } else if (rawIntl === 'true') {
    isInternational = true;
  } else {
    errors.push('isInternational must be true or false');
  }

  const rawNotes = record.notes === null || record.notes === undefined ? '' : String(record.notes);
  const normalizedNotes = rawNotes.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (normalizedNotes.length > 150) {
    errors.push('notes max length is 150');
  }
  const notes = normalizedNotes.length > 0 ? normalizedNotes : null;

  if (errors.length > 0) {
    return { valid: false, student: null, error: errors.join('; ') };
  }

  return {
    valid: true,
    student: {
      isuId,
      fullName,
      group,
      dormitoryNumber,
      room,
      accommodationPeriod,
      isInternational,
      notes
    },
    error: null
  };
}
