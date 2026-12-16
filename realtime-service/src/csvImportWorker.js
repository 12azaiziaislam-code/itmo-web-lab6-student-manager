import { parentPort, workerData } from 'node:worker_threads';
import { parseCsvText, REQUIRED_COLUMNS, validateStudentRow } from './csvUtils.js';

function normalizeNotes(notes) {
  if (notes === null || notes === undefined) return '';
  return String(notes).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

function studentsEqual(a, b) {
  return (
    String(a.isuId ?? '').trim() === String(b.isuId ?? '').trim() &&
    String(a.fullName ?? '').trim() === String(b.fullName ?? '').trim() &&
    String(a.group ?? a.studentGroup ?? '').trim().toUpperCase() ===
      String(b.group ?? b.studentGroup ?? '').trim().toUpperCase() &&
    Number(a.dormitoryNumber) === Number(b.dormitoryNumber) &&
    Number(a.room) === Number(b.room) &&
    String(a.accommodationPeriod ?? '').trim() === String(b.accommodationPeriod ?? '').trim() &&
    Boolean(a.isInternational) === Boolean(b.isInternational) &&
    normalizeNotes(a.notes) === normalizeNotes(b.notes)
  );
}

async function apiRequest(baseUrl, token, method, pathSuffix, body) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json'
  };
  const options = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }

  const res = await fetch(`${baseUrl}${pathSuffix}`, options);
  let data = null;
  const contentType = res.headers.get('content-type') || '';
  if (res.status !== 204 && contentType.includes('application/json')) {
    data = await res.json().catch(() => null);
  }
  return { ok: res.ok, status: res.status, data };
}

function errorText(data, fallback) {
  if (!data) return fallback;
  return data.message || data.error || fallback;
}

async function runImport() {
  const { csvText, conflictMode, javaApiUrl, token } = workerData;
  const baseUrl = String(javaApiUrl).replace(/\/$/, '');
  const mode = conflictMode === 'overwrite' ? 'overwrite' : 'skip';

  const { headers, rows } = parseCsvText(csvText);
  if (headers.length === 0) {
    throw new Error('CSV file is empty');
  }

  const missingHeaders = REQUIRED_COLUMNS.filter((col) => !headers.includes(col));
  if (missingHeaders.length > 0) {
    throw new Error(`Missing required CSV columns: ${missingHeaders.join(', ')}`);
  }

  const conflicts = [];
  const errors = [];
  const validRows = [];
  const seenIsuIds = new Set();

  for (const row of rows) {
    if (row.values.length !== headers.length) {
      errors.push({
        lineNumber: row.lineNumber,
        isuId: row.values[0] || null,
        message: `Expected ${headers.length} columns, found ${row.values.length}`
      });
      continue;
    }

    const record = {};
    for (let i = 0; i < headers.length; i += 1) {
      record[headers[i]] = row.values[i];
    }

    const check = validateStudentRow(record);
    if (!check.valid) {
      errors.push({
        lineNumber: row.lineNumber,
        isuId: String(record.isuId ?? '').trim() || null,
        message: check.error
      });
      continue;
    }

    if (seenIsuIds.has(check.student.isuId)) {
      conflicts.push({
        lineNumber: row.lineNumber,
        isuId: check.student.isuId,
        reason: 'Duplicate isuId in CSV file'
      });
      continue;
    }

    seenIsuIds.add(check.student.isuId);
    validRows.push({ lineNumber: row.lineNumber, student: check.student });
  }

  let created = 0;
  let updated = 0;
  let unchanged = 0;
  let skipped = conflicts.length;
  let processed = 0;
  const total = validRows.length;

  for (const item of validRows) {
    const { lineNumber, student } = item;
    const isuId = student.isuId;
    const { isuId: _ignored, ...updateBody } = student;

    try {
      const existingRes = await apiRequest(baseUrl, token, 'GET', `/students/${encodeURIComponent(isuId)}`);

      if (existingRes.status === 404) {
        const postRes = await apiRequest(baseUrl, token, 'POST', '/students', student);
        if (postRes.ok) {
          created += 1;
        } else if (postRes.status === 409) {
          if (mode === 'overwrite') {
            const putRes = await apiRequest(baseUrl, token, 'PUT', `/students/${encodeURIComponent(isuId)}`, updateBody);
            if (putRes.ok) {
              updated += 1;
            } else {
              errors.push({ lineNumber, isuId, message: errorText(putRes.data, `HTTP ${putRes.status}`) });
            }
          } else {
            skipped += 1;
            conflicts.push({ lineNumber, isuId, reason: 'Already exists' });
          }
        } else {
          errors.push({ lineNumber, isuId, message: errorText(postRes.data, `HTTP ${postRes.status}`) });
        }
      } else if (existingRes.ok && existingRes.data) {
        if (studentsEqual(student, existingRes.data)) {
          unchanged += 1;
        } else if (mode === 'skip') {
          skipped += 1;
          conflicts.push({ lineNumber, isuId, reason: 'Already exists' });
        } else {
          const putRes = await apiRequest(baseUrl, token, 'PUT', `/students/${encodeURIComponent(isuId)}`, updateBody);
          if (putRes.ok) {
            updated += 1;
          } else if (putRes.status === 404) {
            const postRes = await apiRequest(baseUrl, token, 'POST', '/students', student);
            if (postRes.ok) {
              created += 1;
            } else {
              errors.push({ lineNumber, isuId, message: errorText(postRes.data, `HTTP ${postRes.status}`) });
            }
          } else {
            errors.push({ lineNumber, isuId, message: errorText(putRes.data, `HTTP ${putRes.status}`) });
          }
        }
      } else {
        errors.push({ lineNumber, isuId, message: errorText(existingRes.data, `HTTP ${existingRes.status}`) });
      }
    } catch (err) {
      errors.push({ lineNumber, isuId, message: err?.message || 'Request failed' });
    }

    processed += 1;
    if (processed % 5 === 0 || processed === total) {
      parentPort.postMessage({
        type: 'progress',
        processed,
        total
      });
    }
  }

  parentPort.postMessage({
    type: 'done',
    summary: {
      totalRows: rows.length,
      created,
      updated,
      unchanged,
      skipped,
      errorsCount: errors.length
    },
    conflicts,
    errors
  });
}

runImport().catch((err) => {
  parentPort.postMessage({
    type: 'error',
    message: err?.message || 'CSV import failed'
  });
});
