import { sanitizeErrorCode } from './errors.js';

export const BROKER_STATES = Object.freeze({
  IDLE: 'IDLE',
  RESIDENT_READY: 'RESIDENT_READY',
  SWITCHING_TO_WORKER: 'SWITCHING_TO_WORKER',
  RUNNING_BATCH: 'RUNNING_BATCH',
  SWITCHING_TO_RESIDENT: 'SWITCHING_TO_RESIDENT',
  RECOVERING: 'RECOVERING',
  PAUSED: 'PAUSED',
});

const VALID_STATES = new Set(Object.values(BROKER_STATES));
const VALID_LEVELS = new Set(['info', 'warn', 'error']);
const VALID_BATCH_STATUSES = new Set([
  'queued',
  'running',
  'succeeded',
  'failed',
  'paused',
  'cancelled',
  'interrupted',
]);
const VALID_WORKER_TYPES = new Set(['comfyui', 'http', 'command']);
const OPAQUE_ID_RE = /^[a-z0-9_-]{4,64}$/i;
const SAFE_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

const ALLOWED_META_KEYS = new Set([
  'attempt',
  'maxAttempts',
  'count',
  'totalJobs',
  'succeededJobs',
  'failedJobs',
  'cancelledJobs',
  'pendingJobs',
  'freeMiB',
  'totalMiB',
  'usedMiB',
  'thresholdMiB',
  'durationMs',
  'exitCode',
  'consecutiveFailures',
  'retryable',
  'restored',
]);

function safeNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function safeOpaqueId(v) {
  return typeof v === 'string' && OPAQUE_ID_RE.test(v) ? v : null;
}

function safeEnum(v, allowed) {
  return typeof v === 'string' && allowed.has(v) ? v : null;
}

/**
 * Filter event metadata to strictly numeric/boolean allow-listed telemetry.
 * Strings are never copied from event meta so paths/prompts/names cannot leak.
 */
export function sanitizeEventMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const out = {};
  for (const key of ALLOWED_META_KEYS) {
    if (!Object.hasOwn(meta, key)) continue;
    const val = meta[key];
    if (typeof val === 'number' && Number.isFinite(val)) out[key] = val;
    else if (typeof val === 'boolean') out[key] = val;
  }
  return out;
}

/**
 * Strictly redacted snapshot for public GET /status.
 * Never includes prompts, specs, local paths, clientJobIds, model names, URLs, or raw errors.
 */
export function redactStatus(snapshot) {
  const state = safeEnum(snapshot?.state, VALID_STATES) ?? BROKER_STATES.IDLE;
  const gpuRaw = snapshot?.gpu ?? {};
  const gpu = {
    available: gpuRaw.available === true,
    probe: typeof gpuRaw.probe === 'string' && ['auto', 'nvidia-smi', 'none'].includes(gpuRaw.probe)
      ? gpuRaw.probe
      : 'none',
    freeMiB: safeNumber(gpuRaw.freeMiB),
    totalMiB: safeNumber(gpuRaw.totalMiB),
    usedMiB: safeNumber(gpuRaw.usedMiB),
  };

  const resident = {
    ready: snapshot?.resident?.ready === true,
    managed: snapshot?.resident?.managed === true,
  };

  const activeWorker = snapshot?.activeWorker
    ? {
        type: safeEnum(snapshot.activeWorker.type, VALID_WORKER_TYPES) ?? 'command',
        ready: snapshot.activeWorker.ready === true,
      }
    : null;

  let activeBatch = null;
  if (snapshot?.activeBatch && typeof snapshot.activeBatch === 'object') {
    const b = snapshot.activeBatch;
    const totalJobs = safeNumber(b.totalJobs) ?? 0;
    const succeededJobs = safeNumber(b.succeededJobs) ?? 0;
    const failedJobs = safeNumber(b.failedJobs) ?? 0;
    const cancelledJobs = safeNumber(b.cancelledJobs) ?? 0;
    const runningJobs = safeNumber(b.runningJobs) ?? 0;
    const pendingJobs = safeNumber(b.pendingJobs) ?? 0;
    const done = succeededJobs + failedJobs + cancelledJobs;
    activeBatch = {
      id: safeOpaqueId(b.id),
      status: safeEnum(b.status, VALID_BATCH_STATUSES) ?? 'queued',
      totalJobs,
      pendingJobs,
      runningJobs,
      succeededJobs,
      failedJobs,
      cancelledJobs,
      progressRatio: totalJobs > 0 ? Math.min(1, Number((done / totalJobs).toFixed(4))) : 0,
      consecutiveFailures: safeNumber(b.consecutiveFailures) ?? 0,
      startedAt: typeof b.startedAt === 'string' ? b.startedAt : null,
      updatedAt: typeof b.updatedAt === 'string' ? b.updatedAt : null,
    };
  }

  return {
    state,
    gpu,
    resident,
    activeWorker,
    activeBatch,
    lastErrorCode: sanitizeErrorCode(snapshot?.lastErrorCode),
    uptimeMs: safeNumber(snapshot?.uptimeMs) ?? 0,
    updatedAt: typeof snapshot?.updatedAt === 'string' ? snapshot.updatedAt : new Date().toISOString(),
  };
}

/**
 * Strictly redacted event row for public GET /events.
 * Drops messageLocal and any non-allow-listed metadata.
 */
export function redactEvent(row) {
  const code = typeof row?.code === 'string' && SAFE_CODE_RE.test(row.code)
    ? row.code
    : 'EVENT';
  return {
    id: safeNumber(row?.id) ?? 0,
    ts: typeof row?.ts === 'string' ? row.ts : null,
    level: safeEnum(row?.level, VALID_LEVELS) ?? 'info',
    code,
    state: safeEnum(row?.state, VALID_STATES),
    batchId: safeOpaqueId(row?.batch_id ?? row?.batchId),
    jobId: safeOpaqueId(row?.job_id ?? row?.jobId),
    meta: sanitizeEventMeta(
      typeof row?.meta_json === 'string'
        ? safeParseJson(row.meta_json)
        : row?.meta,
    ),
  };
}

function safeParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}
