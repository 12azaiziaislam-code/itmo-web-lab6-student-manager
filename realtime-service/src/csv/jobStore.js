import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';

export const NON_TERMINAL_STATES = new Set([
  'queued',
  'uploading',
  'validating',
  'awaiting_confirmation',
  'running',
  'waiting_for_token'
]);

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function renameAtomicWithRetry(src, dest, maxAttempts = 5) {
  let attempt = 0;
  while (true) {
    try {
      await rename(src, dest);
      return;
    } catch (err) {
      attempt += 1;
      if (attempt < maxAttempts && (err?.code === 'EPERM' || err?.code === 'EBUSY')) {
        await sleep(15 * attempt);
        continue;
      }
      throw err;
    }
  }
}

/**
 * Atomically writes a JSON payload to disk using write -> fsync -> rename.
 */
export async function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });

  const suffix = `${process.pid}.${randomBytes(4).toString('hex')}`;
  const tmpPath = `${filePath}.tmp.${suffix}`;
  const json = JSON.stringify(data, null, 2);

  let fh = null;
  try {
    fh = await open(tmpPath, 'w');
    await fh.writeFile(json, 'utf8');
    await fh.sync();
    await fh.close();
    fh = null;
    await renameAtomicWithRetry(tmpPath, filePath);
  } catch (err) {
    if (fh) {
      try {
        await fh.close();
      } catch {
        // ignore close errors on failure path
      }
    }
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Persistent job state store backed by a single atomically-replaced JSON file
 * plus a managed tmp directory for uploaded CSV files.
 * Never persists accessToken or secrets.
 */
export class JobStore {
  constructor(storageDir) {
    if (!storageDir) {
      throw new TypeError('JobStore requires a storageDir path');
    }
    this.storageDir = storageDir;
    this.stateFile = path.join(storageDir, 'import-jobs.json');
    this.tmpDir = path.join(storageDir, 'tmp');
    this.jobs = new Map();
    this._writeChain = Promise.resolve();
  }

  /**
   * Loads persisted jobs on startup, marks any unfinished job as INTERRUPTED,
   * persists the recovered state atomically, and cleans up orphaned tmp files.
   */
  async init() {
    await mkdir(this.storageDir, { recursive: true });
    await mkdir(this.tmpDir, { recursive: true });

    let loaded = [];
    try {
      const raw = await readFile(this.stateFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.jobs)) {
        loaded = parsed.jobs;
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        throw err;
      }
    }

    let changed = false;
    const now = new Date().toISOString();

    for (const job of loaded) {
      if (!job || !job.jobId) continue;
      if (NON_TERMINAL_STATES.has(job.state)) {
        job.state = 'interrupted';
        job.updatedAt = now;
        job.error = {
          code: 'INTERRUPTED',
          message: 'Service restarted while import job was unfinished'
        };
        changed = true;
      }
      this.jobs.set(job.jobId, job);
    }

    if (changed) {
      await this.flush();
    }

    // Sweep orphaned temp files from previous runs
    try {
      const entries = await readdir(this.tmpDir);
      await Promise.all(
        entries.map((entry) => rm(path.join(this.tmpDir, entry), { force: true }).catch(() => {}))
      );
    } catch {
      // ignore if tmpDir is inaccessible
    }

    return Array.from(this.jobs.values());
  }

  get(jobId) {
    const job = this.jobs.get(jobId);
    return job ? structuredClone(job) : null;
  }

  list() {
    return Array.from(this.jobs.values()).map((j) => structuredClone(j));
  }

  async save(jobSnapshot) {
    // Strip any accidental secret fields before persisting
    const sanitized = { ...structuredClone(jobSnapshot) };
    delete sanitized.accessToken;
    delete sanitized.refreshToken;
    delete sanitized.token;

    this.jobs.set(sanitized.jobId, sanitized);
    await this.flush();
    return structuredClone(sanitized);
  }

  flush() {
    const snapshot = {
      version: 1,
      updatedAt: new Date().toISOString(),
      jobs: Array.from(this.jobs.values())
    };

    const next = this._writeChain.then(() => atomicWriteJson(this.stateFile, snapshot));
    // Keep chain alive even if one write fails
    this._writeChain = next.catch(() => {});
    return next;
  }

  getTempFilePath(jobId) {
    return path.join(this.tmpDir, `${jobId}.csv`);
  }

  async removeTempFile(filePath) {
    if (!filePath) return;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        await rm(filePath, { force: true });
        return;
      } catch (err) {
        if (attempt < 4 && (err?.code === 'EBUSY' || err?.code === 'EPERM')) {
          await sleep(20 * attempt);
          continue;
        }
        return;
      }
    }
  }
}