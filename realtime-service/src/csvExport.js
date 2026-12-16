import { randomUUID } from 'node:crypto';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { formatCsvHeader, formatCsvRow } from './csvUtils.js';

const PAGE_SIZE = 100;
const CHUNK_SIZE = 16 * 1024;
const HIGH_WATER_BYTES = 64 * 1024;

const FILTER_KEYS = [
  'search',
  'fullName',
  'group',
  'isuId',
  'dormitoryNumber',
  'room',
  'accommodationFrom',
  'accommodationTo',
  'isInternational',
  'notes'
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runCsvExport({ client, javaApiUrl, filters = {}, requestId = null, isCancelled = () => false }) {
  const jobId = randomUUID();
  const baseUrl = javaApiUrl.replace(/\/$/, '');

  client.send({
    type: 'csv.export.started',
    requestId,
    payload: { jobId }
  });

  async function* fetchPages() {
    let offset = 0;

    while (true) {
      if (isCancelled()) {
        throw new Error('Client disconnected');
      }

      const url = new URL(`${baseUrl}/students`);
      url.searchParams.set('limit', String(PAGE_SIZE));
      url.searchParams.set('offset', String(offset));
      url.searchParams.set('sortBy', 'isuId');
      url.searchParams.set('order', 'asc');

      if (filters && typeof filters === 'object') {
        for (const key of FILTER_KEYS) {
          const val = filters[key];
          if (val !== undefined && val !== null && String(val).trim() !== '') {
            url.searchParams.set(key, String(val).trim());
          }
        }
      }

      const res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${client.token}`,
          Accept: 'application/json'
        }
      });

      if (!res.ok) {
        throw new Error(`Backend export fetch failed with HTTP ${res.status}`);
      }

      const items = await res.json();
      if (!Array.isArray(items) || items.length === 0) {
        break;
      }

      for (const student of items) {
        yield student;
      }

      offset += items.length;
      if (items.length < PAGE_SIZE) {
        break;
      }
    }
  }

  let headerSent = false;
  const csvTransform = new Transform({
    objectMode: true,
    highWaterMark: 1,
    transform(student, _enc, callback) {
      if (!headerSent) {
        headerSent = true;
        this.push({ text: formatCsvHeader(','), rows: 0 });
      }
      this.push({ text: formatCsvRow(student, ','), rows: 1 });
      callback();
    },
    flush(callback) {
      if (!headerSent) {
        headerSent = true;
        this.push({ text: formatCsvHeader(','), rows: 0 });
      }
      callback();
    }
  });

  let seq = 0;
  let totalRows = 0;
  let pendingText = '';
  let pendingBytes = 0;

  async function flushChunk() {
    if (pendingBytes === 0) return;

    while (client.getBufferedAmount() > HIGH_WATER_BYTES) {
      if (isCancelled()) {
        throw new Error('Client disconnected');
      }
      await sleep(20);
    }

    const data = pendingText;
    pendingText = '';
    pendingBytes = 0;

    client.send({
      type: 'csv.export.chunk',
      payload: {
        jobId,
        seq,
        data,
        rowsSent: totalRows
      }
    });
    seq += 1;
  }

  const wsWritable = new Writable({
    objectMode: true,
    highWaterMark: 1,
    async write(item, _enc, callback) {
      try {
        const bytes = Buffer.byteLength(item.text, 'utf8');
        if (pendingBytes > 0 && pendingBytes + bytes > CHUNK_SIZE) {
          await flushChunk();
        }
        pendingText += item.text;
        pendingBytes += bytes;
        totalRows += item.rows;
        if (pendingBytes >= CHUNK_SIZE) {
          await flushChunk();
        }
        callback();
      } catch (err) {
        callback(err);
      }
    },
    async final(callback) {
      try {
        await flushChunk();
        callback();
      } catch (err) {
        callback(err);
      }
    }
  });

  try {
    const source = Readable.from(fetchPages(), { objectMode: true, highWaterMark: 1 });
    await pipeline(source, csvTransform, wsWritable);

    if (!isCancelled()) {
      client.send({
        type: 'csv.export.done',
        payload: {
          jobId,
          totalRows
        }
      });
    }
  } catch (err) {
    if (!isCancelled()) {
      client.send({
        type: 'error',
        requestId: null,
        payload: {
          code: 'EXPORT_ERROR',
          message: err?.message || 'CSV export failed',
          jobId
        }
      });
    }
  }
}
