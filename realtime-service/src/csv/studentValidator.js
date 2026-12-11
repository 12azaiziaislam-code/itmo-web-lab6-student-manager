import { computeRowHash } from './rowHash.js';

const ISU_ID_RE = /^\d{6}$/;
const FULL_NAME_UI_RE = /^[A-Za-zА-Яа-яЁё\s-]+$/;
const GROUP_RE = /^[A-Z]\d{4}$/;
const STRICT_INT_RE = /^\d+$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ROW_HASH_RE = /^[0-9a-f]{64}$/;

export const FRONTEND_MIN_DATE = '2020-01-01';
export const FRONTEND_MAX_DATE = '2035-12-31';

function isRealCalendarDate(dateStr) {
  const match = ISO_DATE_RE.exec(dateStr);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;

  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Validates and normalizes a parsed CSV record against Java StudentRequestDto rules
 * and (by default) the 3 extra frontend StudentModal.vue rules:
 *   1. fullName letters/spaces/hyphens regex
 *   2. accommodationPeriod range [2020-01-01 .. 2035-12-31]
 *   3. group auto-uppercase before ^[A-Z]\d{4}$ check
 */
export function validateStudentRecord(record, options = {}) {
  const { applyFrontendRules = true } = options;
  const errors = [];

  if (!record || typeof record !== 'object') {
    return {
      valid: false,
      student: null,
      csvRowHash: null,
      computedRowHash: null,
      errors: [{ field: 'row', code: 'INVALID_ROW', message: 'Record must be an object' }]
    };
  }

  // 1. isuId (Java: @NotBlank, ^\d{6}$)
  const isuId = String(record.isuId ?? '').trim();
  if (!isuId) {
    errors.push({ field: 'isuId', code: 'REQUIRED', message: 'ISU ID is required' });
  } else if (!ISU_ID_RE.test(isuId)) {
    errors.push({ field: 'isuId', code: 'INVALID_FORMAT', message: 'ISU ID must be exactly 6 digits' });
  }

  // 2. fullName (Java: @NotBlank, max 50; Frontend: letters, spaces, hyphens)
  const fullName = String(record.fullName ?? '').trim();
  if (!fullName) {
    errors.push({ field: 'fullName', code: 'REQUIRED', message: 'Full name is required' });
  } else if (fullName.length > 50) {
    errors.push({ field: 'fullName', code: 'MAX_LENGTH', message: 'Full name max length is 50' });
  } else if (applyFrontendRules && !FULL_NAME_UI_RE.test(fullName)) {
    errors.push({
      field: 'fullName',
      code: 'INVALID_FORMAT',
      message: 'Full name may contain only Latin/Cyrillic letters, spaces, and hyphens'
    });
  }

  // 3. group (Java: @NotBlank, ^[A-Z]\d{4}$; Frontend: auto-uppercases)
  const rawGroup = String(record.group ?? '').trim();
  const group = applyFrontendRules ? rawGroup.toUpperCase() : rawGroup;
  if (!group) {
    errors.push({ field: 'group', code: 'REQUIRED', message: 'Group is required' });
  } else if (!GROUP_RE.test(group)) {
    errors.push({ field: 'group', code: 'INVALID_FORMAT', message: 'Group format must be like P3278' });
  }

  // 4. dormitoryNumber (Java: @NotNull, @Min(1), @Max(99))
  const rawDorm = String(record.dormitoryNumber ?? '').trim();
  let dormitoryNumber = null;
  if (!rawDorm) {
    errors.push({ field: 'dormitoryNumber', code: 'REQUIRED', message: 'Dormitory number is required' });
  } else if (!STRICT_INT_RE.test(rawDorm)) {
    errors.push({
      field: 'dormitoryNumber',
      code: 'INVALID_INTEGER',
      message: 'Dormitory number must be an integer'
    });
  } else {
    dormitoryNumber = Number(rawDorm);
    if (dormitoryNumber < 1 || dormitoryNumber > 99) {
      errors.push({
        field: 'dormitoryNumber',
        code: 'OUT_OF_RANGE',
        message: 'Dormitory number must be between 1 and 99'
      });
    }
  }

  // 5. room (Java: @NotNull, @Min(1), @Max(9999))
  const rawRoom = String(record.room ?? '').trim();
  let room = null;
  if (!rawRoom) {
    errors.push({ field: 'room', code: 'REQUIRED', message: 'Room is required' });
  } else if (!STRICT_INT_RE.test(rawRoom)) {
    errors.push({ field: 'room', code: 'INVALID_INTEGER', message: 'Room must be an integer' });
  } else {
    room = Number(rawRoom);
    if (room < 1 || room > 9999) {
      errors.push({ field: 'room', code: 'OUT_OF_RANGE', message: 'Room must be between 1 and 9999' });
    }
  }

  // 6. accommodationPeriod (Java: @NotNull, LocalDate; Frontend: 2020-01-01 .. 2035-12-31)
  const accommodationPeriod = String(record.accommodationPeriod ?? '').trim();
  if (!accommodationPeriod) {
    errors.push({
      field: 'accommodationPeriod',
      code: 'REQUIRED',
      message: 'Accommodation period is required'
    });
  } else if (!isRealCalendarDate(accommodationPeriod)) {
    errors.push({
      field: 'accommodationPeriod',
      code: 'INVALID_DATE',
      message: 'Accommodation period must be a valid YYYY-MM-DD date'
    });
  } else if (
    applyFrontendRules &&
    (accommodationPeriod < FRONTEND_MIN_DATE || accommodationPeriod > FRONTEND_MAX_DATE)
  ) {
    errors.push({
      field: 'accommodationPeriod',
      code: 'OUT_OF_RANGE',
      message: `Accommodation period must be between ${FRONTEND_MIN_DATE} and ${FRONTEND_MAX_DATE}`
    });
  }

  // 7. isInternational (Java: Boolean, null defaults to false)
  const rawIntl = String(record.isInternational ?? '').trim().toLowerCase();
  let isInternational = false;
  if (rawIntl === '' || rawIntl === 'false') {
    isInternational = false;
  } else if (rawIntl === 'true') {
    isInternational = true;
  } else {
    errors.push({
      field: 'isInternational',
      code: 'INVALID_BOOLEAN',
      message: 'isInternational must be true, false, or empty'
    });
  }

  // 8. notes (Java: @Size(max = 150), optional/nullable)
  const rawNotes = record.notes == null ? '' : String(record.notes);
  const normalizedNotes = rawNotes.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  let notes = null;
  if (normalizedNotes.length > 150) {
    errors.push({ field: 'notes', code: 'MAX_LENGTH', message: 'Notes max length is 150' });
  } else {
    notes = normalizedNotes.length > 0 ? normalizedNotes : null;
  }

  // 9. Optional rowHash column (64-char lowercase hex SHA-256)
  const rawHash = record.rowHash == null ? '' : String(record.rowHash).trim().toLowerCase();
  let csvRowHash = null;
  if (rawHash.length > 0) {
    if (!ROW_HASH_RE.test(rawHash)) {
      errors.push({
        field: 'rowHash',
        code: 'INVALID_FORMAT',
        message: 'rowHash must be a 64-character hex SHA-256 string'
      });
    } else {
      csvRowHash = rawHash;
    }
  }

  if (errors.length > 0) {
    return {
      valid: false,
      student: null,
      csvRowHash,
      computedRowHash: null,
      errors
    };
  }

  const student = {
    isuId,
    fullName,
    group,
    dormitoryNumber,
    room,
    accommodationPeriod,
    isInternational,
    notes
  };

  return {
    valid: true,
    student,
    csvRowHash,
    computedRowHash: computeRowHash(student),
    errors: []
  };
}