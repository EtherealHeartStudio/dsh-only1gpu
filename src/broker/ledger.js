import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sanitizeEventMeta } from '../shared/redact.js';

export function newOpaqueId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

export function hashSpec(spec) {
  const canonical = JSON.stringify(sortKeys(spec));
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortKeys(value[key]);
    }
    return out;
  }
  return value;
}

function nowIso() {
  return new Date().toISOString();
}

function safeJsonParse(text, fallback = null) {
  if (typeof text !== 'string' || !text.length) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export class Ledger {
  /**
   * @param {string} dbPath
   */
  constructor(dbPath) {
    this.dbPath = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this._migrate();
  }

  _migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS batches (
        id TEXT PRIMARY KEY,
        worker_name TEXT NOT NULL,
        worker_type TEXT NOT NULL,
        status TEXT NOT NULL,
        total_jobs INTEGER NOT NULL,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        error_local TEXT,
        resident_restored INTEGER,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        client_job_id TEXT,
        spec_json TEXT NOT NULL,
        spec_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL,
        timeout_ms INTEGER,
        worker_job_id TEXT,
        outputs_json TEXT,
        error_code TEXT,
        error_local TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (batch_id) REFERENCES batches(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_batch_seq ON jobs(batch_id, seq);
      CREATE INDEX IF NOT EXISTS idx_batches_status ON batches(status);

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        level TEXT NOT NULL,
        code TEXT NOT NULL,
        state TEXT,
        batch_id TEXT,
        job_id TEXT,
        meta_json TEXT NOT NULL DEFAULT '{}',
        message_local TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_events_id ON events(id);
    `);
  }

  close() {
    this.db.close();
  }

  /**
   * Persist a new batch and all its jobs atomically.
   */
  createBatch({ workerName, workerType, jobs }) {
    const batchId = newOpaqueId('b');
    const ts = nowIso();
    const insertBatch = this.db.prepare(`
      INSERT INTO batches (
        id, worker_name, worker_type, status, total_jobs,
        consecutive_failures, created_at, updated_at
      ) VALUES (?, ?, ?, 'queued', ?, 0, ?, ?)
    `);
    const insertJob = this.db.prepare(`
      INSERT INTO jobs (
        id, batch_id, seq, client_job_id, spec_json, spec_hash,
        status, attempts, max_attempts, timeout_ms, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)
    `);

    const jobIds = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      insertBatch.run(batchId, workerName, workerType, jobs.length, ts, ts);
      for (let i = 0; i < jobs.length; i++) {
        const j = jobs[i];
        const jobId = newOpaqueId('j');
        jobIds.push(jobId);
        insertJob.run(
          jobId,
          batchId,
          i,
          j.clientJobId ?? null,
          JSON.stringify(j.spec),
          j.specHash,
          j.maxAttempts,
          j.timeoutMs ?? null,
          ts,
          ts,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return { batchId, jobIds, createdAt: ts };
  }

  getBatch(batchId) {
    const row = this.db.prepare('SELECT * FROM batches WHERE id = ?').get(batchId);
    if (!row) return null;
    const counts = this.getBatchCounts(batchId);
    return {
      id: row.id,
      workerName: row.worker_name,
      workerType: row.worker_type,
      status: row.status,
      totalJobs: row.total_jobs,
      consecutiveFailures: row.consecutive_failures,
      errorCode: row.error_code ?? null,
      errorLocal: row.error_local ?? null,
      residentRestored: row.resident_restored === null ? null : row.resident_restored === 1,
      createdAt: row.created_at,
      startedAt: row.started_at ?? null,
      finishedAt: row.finished_at ?? null,
      updatedAt: row.updated_at,
      ...counts,
    };
  }

  getBatchCounts(batchId) {
    const rows = this.db.prepare(
      'SELECT status, COUNT(*) AS cnt FROM jobs WHERE batch_id = ? GROUP BY status',
    ).all(batchId);
    const counts = {
      pendingJobs: 0,
      runningJobs: 0,
      succeededJobs: 0,
      failedJobs: 0,
      cancelledJobs: 0,
    };
    for (const row of rows) {
      if (row.status === 'pending') counts.pendingJobs = row.cnt;
      else if (row.status === 'running') counts.runningJobs = row.cnt;
      else if (row.status === 'succeeded') counts.succeededJobs = row.cnt;
      else if (row.status === 'failed') counts.failedJobs = row.cnt;
      else if (row.status === 'cancelled') counts.cancelledJobs = row.cnt;
    }
    return counts;
  }

  getBatchLocalSummary(batchId) {
    const batch = this.getBatch(batchId);
    if (!batch) return null;
    const jobs = this.getJobsForBatch(batchId).map((j) => ({
      id: j.id,
      clientJobId: j.clientJobId,
      seq: j.seq,
      specHash: j.specHash,
      status: j.status,
      attempts: j.attempts,
      maxAttempts: j.maxAttempts,
      workerJobId: j.workerJobId,
      outputs: j.outputs,
      errorCode: j.errorCode,
      errorLocal: j.errorLocal,
      startedAt: j.startedAt,
      finishedAt: j.finishedAt,
    }));
    return { ...batch, jobs };
  }

  getJobsForBatch(batchId) {
    const rows = this.db.prepare(
      'SELECT * FROM jobs WHERE batch_id = ? ORDER BY seq ASC',
    ).all(batchId);
    return rows.map((row) => this._mapJob(row));
  }

  getJob(jobId) {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
    return row ? this._mapJob(row) : null;
  }

  _mapJob(row) {
    return {
      id: row.id,
      batchId: row.batch_id,
      seq: row.seq,
      clientJobId: row.client_job_id ?? null,
      spec: safeJsonParse(row.spec_json, null),
      specHash: row.spec_hash,
      status: row.status,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      timeoutMs: row.timeout_ms ?? null,
      workerJobId: row.worker_job_id ?? null,
      outputs: safeJsonParse(row.outputs_json, []),
      errorCode: row.error_code ?? null,
      errorLocal: row.error_local ?? null,
      createdAt: row.created_at,
      startedAt: row.started_at ?? null,
      finishedAt: row.finished_at ?? null,
      updatedAt: row.updated_at,
    };
  }

  listUnfinishedBatches() {
    const rows = this.db.prepare(`
      SELECT id FROM batches
      WHERE status IN ('queued', 'running', 'paused', 'interrupted')
      ORDER BY created_at ASC
    `).all();
    return rows.map((r) => this.getBatch(r.id)).filter(Boolean);
  }

  updateBatch(batchId, patch) {
    const ts = nowIso();
    const sets = ['updated_at = ?'];
    const values = [ts];

    if (patch.status !== undefined) {
      sets.push('status = ?');
      values.push(patch.status);
    }
    if (patch.consecutiveFailures !== undefined) {
      sets.push('consecutive_failures = ?');
      values.push(patch.consecutiveFailures);
    }
    if (patch.errorCode !== undefined) {
      sets.push('error_code = ?');
      values.push(patch.errorCode);
    }
    if (patch.errorLocal !== undefined) {
      sets.push('error_local = ?');
      values.push(patch.errorLocal);
    }
    if (patch.residentRestored !== undefined) {
      sets.push('resident_restored = ?');
      values.push(patch.residentRestored === null ? null : patch.residentRestored ? 1 : 0);
    }
    if (patch.startedAt !== undefined) {
      sets.push('started_at = ?');
      values.push(patch.startedAt);
    }
    if (patch.finishedAt !== undefined) {
      sets.push('finished_at = ?');
      values.push(patch.finishedAt);
    }

    values.push(batchId);
    this.db.prepare(`UPDATE batches SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  updateJob(jobId, patch) {
    const ts = nowIso();
    const sets = ['updated_at = ?'];
    const values = [ts];

    if (patch.status !== undefined) {
      sets.push('status = ?');
      values.push(patch.status);
    }
    if (patch.attempts !== undefined) {
      sets.push('attempts = ?');
      values.push(patch.attempts);
    }
    if (patch.workerJobId !== undefined) {
      sets.push('worker_job_id = ?');
      values.push(patch.workerJobId);
    }
    if (patch.outputs !== undefined) {
      sets.push('outputs_json = ?');
      values.push(JSON.stringify(patch.outputs ?? []));
    }
    if (patch.errorCode !== undefined) {
      sets.push('error_code = ?');
      values.push(patch.errorCode);
    }
    if (patch.errorLocal !== undefined) {
      sets.push('error_local = ?');
      values.push(patch.errorLocal);
    }
    if (patch.startedAt !== undefined) {
      sets.push('started_at = ?');
      values.push(patch.startedAt);
    }
    if (patch.finishedAt !== undefined) {
      sets.push('finished_at = ?');
      values.push(patch.finishedAt);
    }

    values.push(jobId);
    this.db.prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  /**
   * Append an event row. `meta` is sanitized before persisting, while
   * `messageLocal` is stored strictly for local troubleshooting.
   */
  recordEvent({ level = 'info', code, state = null, batchId = null, jobId = null, meta = {}, messageLocal = null }) {
    const ts = nowIso();
    const safeMeta = sanitizeEventMeta(meta);
    this.db.prepare(`
      INSERT INTO events (ts, level, code, state, batch_id, job_id, meta_json, message_local)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(ts, level, code, state, batchId, jobId, JSON.stringify(safeMeta), messageLocal);
  }

  listEvents(limit = 50) {
    const bounded = Math.max(1, Math.min(500, Math.floor(Number(limit) || 50)));
    return this.db.prepare(
      'SELECT id, ts, level, code, state, batch_id, job_id, meta_json FROM events ORDER BY id DESC LIMIT ?',
    ).all(bounded);
  }
}
