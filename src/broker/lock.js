import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ERROR_CODES, Only1GpuError } from '../shared/errors.js';

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user/privilege level.
    return Boolean(err && typeof err === 'object' && err.code === 'EPERM');
  }
}

function readLockFile(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    if (!raw.trim()) return { empty: true };
    const parsed = JSON.parse(raw);
    return {
      pid: typeof parsed.pid === 'number' ? parsed.pid : null,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : null,
      nonce: typeof parsed.nonce === 'string' ? parsed.nonce : null,
      host: typeof parsed.host === 'string' ? parsed.host : null,
    };
  } catch {
    return { corrupt: true };
  }
}

/**
 * Acquire an exclusive single-instance lockfile with stale PID recovery.
 * @param {string} lockPath
 * @param {{ staleEmptyGraceMs?: number }} [options]
 * @returns {{ lockPath: string, pid: number, startedAt: string, release: () => void }}
 */
export function acquireLock(lockPath, options = {}) {
  const resolved = path.resolve(lockPath);
  const staleEmptyGraceMs = options.staleEmptyGraceMs ?? 2000;
  fs.mkdirSync(path.dirname(resolved), { recursive: true });

  const startedAt = new Date().toISOString();
  const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const payload = JSON.stringify({
    pid: process.pid,
    startedAt,
    nonce,
    host: os.hostname(),
  });

  for (let attempt = 0; attempt < 5; attempt++) {
    let fd;
    try {
      fd = fs.openSync(resolved, 'wx');
      fs.writeFileSync(fd, payload, 'utf8');
      fs.closeSync(fd);
      fd = undefined;

      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        try {
          const current = readLockFile(resolved);
          if (current.nonce === nonce || (current.pid === process.pid && current.startedAt === startedAt)) {
            fs.unlinkSync(resolved);
          }
        } catch {
          // Already removed or inaccessible during shutdown.
        }
      };

      return { lockPath: resolved, pid: process.pid, startedAt, release };
    } catch (err) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error.
        }
      }
      if (!(err && typeof err === 'object' && err.code === 'EEXIST')) {
        throw err;
      }

      const existing = readLockFile(resolved);
      if (existing.pid !== undefined && existing.pid !== null && isPidAlive(existing.pid)) {
        throw new Only1GpuError(
          ERROR_CODES.LOCK_HELD,
          `Another broker instance holds lock ${resolved} (pid=${existing.pid})`,
          { retryable: false, details: { pid: existing.pid } },
        );
      }

      // Check age for empty/corrupt lockfiles to avoid racing a concurrent writer.
      if (existing.empty || existing.corrupt) {
        try {
          const stat = fs.statSync(resolved);
          if (Date.now() - stat.mtimeMs < staleEmptyGraceMs && attempt < 4) {
            // Brief synchronous backoff using Atomics.wait avoids busy spin.
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
            continue;
          }
        } catch {
          // Lock disappeared between open and stat; retry immediately.
          continue;
        }
      }

      // Stale lockfile (dead PID or expired corrupt file): remove and retry.
      try {
        fs.unlinkSync(resolved);
      } catch (unlinkErr) {
        if (!(unlinkErr && typeof unlinkErr === 'object' && unlinkErr.code === 'ENOENT')) {
          throw new Only1GpuError(
            ERROR_CODES.LOCK_HELD,
            `Unable to clear stale lock ${resolved}: ${unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr)}`,
            { retryable: false },
          );
        }
      }
    }
  }

  throw new Only1GpuError(ERROR_CODES.LOCK_HELD, `Failed to acquire lock ${resolved}`, {
    retryable: false,
  });
}
