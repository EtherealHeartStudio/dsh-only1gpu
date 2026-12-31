/**
 * Fixed error codes and classification helpers for dsh-only1gpu.
 * Only codes in ERROR_CODES may cross the public redaction boundary.
 */

export const ERROR_CODES = Object.freeze({
  CONFIG_INVALID: 'CONFIG_INVALID',
  SPEC_FILE_MISSING: 'SPEC_FILE_MISSING',
  WORKFLOW_INVALID: 'WORKFLOW_INVALID',
  MISSING_MODEL_OR_NODE: 'MISSING_MODEL_OR_NODE',
  WORKFLOW_ERROR: 'WORKFLOW_ERROR',
  OOM: 'OOM',
  WORKER_CRASH: 'WORKER_CRASH',
  TRANSIENT: 'TRANSIENT',
  TIMEOUT: 'TIMEOUT',
  NO_PROGRESS: 'NO_PROGRESS',
  VRAM_GATE_TIMEOUT: 'VRAM_GATE_TIMEOUT',
  RESIDENT_STOP_FAILED: 'RESIDENT_STOP_FAILED',
  RESIDENT_RESTORE_FAILED: 'RESIDENT_RESTORE_FAILED',
  WORKER_START_FAILED: 'WORKER_START_FAILED',
  WORKER_STOP_FAILED: 'WORKER_STOP_FAILED',
  LOCK_HELD: 'LOCK_HELD',
  UNAUTHORIZED: 'UNAUTHORIZED',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  BROKER_UNREACHABLE: 'BROKER_UNREACHABLE',
  CANCELLED: 'CANCELLED',
  PAUSED: 'PAUSED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
});

const KNOWN_CODES = new Set(Object.values(ERROR_CODES));

export const NON_RETRYABLE_CODES = new Set([
  ERROR_CODES.CONFIG_INVALID,
  ERROR_CODES.SPEC_FILE_MISSING,
  ERROR_CODES.WORKFLOW_INVALID,
  ERROR_CODES.MISSING_MODEL_OR_NODE,
  ERROR_CODES.UNAUTHORIZED,
  ERROR_CODES.NOT_FOUND,
  ERROR_CODES.CANCELLED,
  ERROR_CODES.PAUSED,
]);

export const RETRYABLE_CODES = new Set([
  ERROR_CODES.OOM,
  ERROR_CODES.WORKER_CRASH,
  ERROR_CODES.TRANSIENT,
  ERROR_CODES.TIMEOUT,
  ERROR_CODES.NO_PROGRESS,
  ERROR_CODES.WORKFLOW_ERROR,
]);

export const SYSTEM_CODES = new Set([
  ERROR_CODES.VRAM_GATE_TIMEOUT,
  ERROR_CODES.RESIDENT_STOP_FAILED,
  ERROR_CODES.RESIDENT_RESTORE_FAILED,
  ERROR_CODES.WORKER_START_FAILED,
  ERROR_CODES.WORKER_STOP_FAILED,
  ERROR_CODES.LOCK_HELD,
  ERROR_CODES.CONFLICT,
  ERROR_CODES.BROKER_UNREACHABLE,
  ERROR_CODES.INTERNAL_ERROR,
]);

export class Only1GpuError extends Error {
  /**
   * @param {string} code - One of ERROR_CODES.
   * @param {string} message - Local diagnostic message (never emitted to public /status or /events).
   * @param {{ retryable?: boolean, cause?: unknown, details?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'Only1GpuError';
    this.code = KNOWN_CODES.has(code) ? code : ERROR_CODES.INTERNAL_ERROR;
    if (typeof options.retryable === 'boolean') {
      this.retryable = options.retryable;
    } else {
      this.retryable = RETRYABLE_CODES.has(this.code);
    }
    if (options.details !== undefined) {
      this.details = options.details;
    }
  }
}

export function isKnownErrorCode(code) {
  return typeof code === 'string' && KNOWN_CODES.has(code);
}

const OOM_RE = /out of memory|cuda error:\s*out of memory|cudnn.*alloc|vram|allocation failed|torch\.OutOfMemoryError/i;
const MISSING_RE = /missing (?:model|node|checkpoint|lora|vae)|model.*not found|value not in list|cannot import|class_type.*does not exist|unknown node/i;
const CRASH_RE = /econnrefused|econnreset|socket hang up|broken pipe|worker exited|process exited|terminated unexpectedly|fetch failed|ehostunreach/i;
const TIMEOUT_RE = /timed out|timeout|aborted due to timeout|etimedout/i;
const TRANSIENT_RE = /temporarily unavailable|502|503|504|429|busy|eagain|try again/i;

/**
 * Map an error or raw error string into a stable code and category.
 * @param {unknown} err
 * @returns {{ code: string, category: 'retryable' | 'non_retryable' | 'system', retryable: boolean }}
 */
export function classifyError(err) {
  if (err && typeof err === 'object' && 'code' in err && isKnownErrorCode(err.code)) {
    const code = /** @type {string} */ (err.code);
    const explicitRetry = 'retryable' in err && typeof err.retryable === 'boolean' ? err.retryable : undefined;
    if (NON_RETRYABLE_CODES.has(code)) {
      return { code, category: 'non_retryable', retryable: false };
    }
    if (RETRYABLE_CODES.has(code)) {
      return { code, category: 'retryable', retryable: explicitRetry ?? true };
    }
    return { code, category: 'system', retryable: explicitRetry ?? false };
  }

  const text = err instanceof Error ? err.message : String(err ?? '');

  if (OOM_RE.test(text)) {
    return { code: ERROR_CODES.OOM, category: 'retryable', retryable: true };
  }
  if (MISSING_RE.test(text)) {
    return { code: ERROR_CODES.MISSING_MODEL_OR_NODE, category: 'non_retryable', retryable: false };
  }
  if (TIMEOUT_RE.test(text)) {
    return { code: ERROR_CODES.TIMEOUT, category: 'retryable', retryable: true };
  }
  if (CRASH_RE.test(text)) {
    return { code: ERROR_CODES.WORKER_CRASH, category: 'retryable', retryable: true };
  }
  if (TRANSIENT_RE.test(text)) {
    return { code: ERROR_CODES.TRANSIENT, category: 'retryable', retryable: true };
  }
  return { code: ERROR_CODES.INTERNAL_ERROR, category: 'system', retryable: false };
}

export function sanitizeErrorCode(code) {
  return isKnownErrorCode(code) ? code : null;
}
