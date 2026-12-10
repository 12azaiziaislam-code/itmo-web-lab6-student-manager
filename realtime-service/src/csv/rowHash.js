import { createHash } from 'node:crypto';

export const CSV_COLUMNS = Object.freeze([
  'isuId',
  'fullName',
  'group',
  'dormitoryNumber',
  'room',
  'accommodationPeriod',
  'isInternational',
  'notes',
  'rowHash'
]);

/**
 * Normalizes a student record into the exact 8-element canonical tuple
 * shared between Node.js and Java (CONTRACT.md Section 5.5).
 */
export function canonicalizeStudent(student) {
  if (!student || typeof student !== 'object') {
    throw new TypeError('Student must be an object');
  }

  const isuId = String(student.isuId ?? '').trim();
  const fullName = String(student.fullName ?? '').trim();
  const group = String(student.group ?? student.studentGroup ?? '').trim().toUpperCase();
  const dormitoryNumber = Number(student.dormitoryNumber);
  const room = Number(student.room);
  const accommodationPeriod = String(student.accommodationPeriod ?? '').trim();
  const isInternational = Boolean(student.isInternational);
  const rawNotes = student.notes == null ? '' : String(student.notes);
  const notes = rawNotes.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();

  return [
    isuId,
    fullName,
    group,
    dormitoryNumber,
    room,
    accommodationPeriod,
    isInternational,
    notes
  ];
}

/**
 * Computes the deterministic 64-char lowercase hex SHA-256 hash over the
 * UTF-8 compact JSON array of the 8 canonical student fields.
 */
export function computeRowHash(student) {
  const payload = JSON.stringify(canonicalizeStudent(student));
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}