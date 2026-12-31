import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ERROR_CODES, Only1GpuError } from '../shared/errors.js';

const execFileAsync = promisify(execFile);

/**
 * Parse a single line from:
 *   nvidia-smi --query-gpu=name,memory.total,memory.free,memory.used --format=csv,noheader,nounits
 */
export function parseNvidiaSmiCsv(output, deviceIndex = 0) {
  const lines = String(output ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const line = lines[deviceIndex] ?? lines[0];
  const parts = line.split(',').map((p) => p.trim());
  if (parts.length < 4) return null;
  const totalMiB = Number(parts[1]);
  const freeMiB = Number(parts[2]);
  const usedMiB = Number(parts[3]);
  if (!Number.isFinite(totalMiB) || !Number.isFinite(freeMiB) || !Number.isFinite(usedMiB)) {
    return null;
  }
  return {
    available: true,
    name: parts[0],
    totalMiB,
    freeMiB,
    usedMiB,
  };
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Only1GpuError(ERROR_CODES.CANCELLED, 'Aborted while waiting', { retryable: false }));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new Only1GpuError(ERROR_CODES.CANCELLED, 'Aborted while waiting', { retryable: false }));
    };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class GpuProbe {
  /**
   * @param {{ probe?: 'auto' | 'nvidia-smi' | 'none', deviceIndex?: number, pollIntervalMs?: number }} [options]
   */
  constructor(options = {}) {
    this.mode = options.probe ?? 'auto';
    this.deviceIndex = options.deviceIndex ?? 0;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
  }

  async sample() {
    if (this.mode === 'none') {
      return {
        available: false,
        probe: 'none',
        name: null,
        totalMiB: null,
        freeMiB: null,
        usedMiB: null,
      };
    }

    try {
      const { stdout } = await execFileAsync(
        'nvidia-smi',
        [
          '--query-gpu=name,memory.total,memory.free,memory.used',
          '--format=csv,noheader,nounits',
        ],
        { timeout: 5000, windowsHide: true },
      );
      const parsed = parseNvidiaSmiCsv(stdout, this.deviceIndex);
      if (!parsed) {
        return {
          available: false,
          probe: this.mode,
          name: null,
          totalMiB: null,
          freeMiB: null,
          usedMiB: null,
        };
      }
      return { ...parsed, probe: this.mode };
    } catch {
      return {
        available: false,
        probe: this.mode,
        name: null,
        totalMiB: null,
        freeMiB: null,
        usedMiB: null,
      };
    }
  }

  /**
   * Poll GPU free VRAM until it meets `freeThresholdMiB` or `timeoutMs` elapses.
   * When mode is `none` or `auto` without nvidia-smi, gate passes cleanly.
   * When mode is explicit `nvidia-smi` and the probe is unavailable, throws VRAM_GATE_TIMEOUT.
   */
  async waitUntilFree(freeThresholdMiB, timeoutMs, options = {}) {
    const threshold = Math.max(0, Number(freeThresholdMiB) || 0);
    if (this.mode === 'none' || threshold === 0) {
      return this.sample();
    }

    const pollMs = options.pollIntervalMs ?? this.pollIntervalMs;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let last = null;

    while (true) {
      last = await this.sample();
      if (!last.available) {
        if (this.mode === 'auto') {
          return last;
        }
      } else if (last.freeMiB >= threshold) {
        return last;
      }

      if (Date.now() >= deadline) {
        throw new Only1GpuError(
          ERROR_CODES.VRAM_GATE_TIMEOUT,
          `VRAM gate timed out waiting for ${threshold} MiB free (last free=${last?.freeMiB ?? 'unavailable'})`,
          { retryable: false, details: { thresholdMiB: threshold, freeMiB: last?.freeMiB ?? null } },
        );
      }

      await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())), options.signal);
    }
  }
}
