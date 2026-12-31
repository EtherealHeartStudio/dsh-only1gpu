import fs from 'node:fs';
import path from 'node:path';
import { ERROR_CODES, Only1GpuError } from './errors.js';

const VALID_GPU_PROBES = new Set(['auto', 'nvidia-smi', 'none']);
const VALID_WORKER_TYPES = new Set(['comfyui', 'http', 'command']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function invalid(message) {
  return new Only1GpuError(ERROR_CODES.CONFIG_INVALID, message, { retryable: false });
}

function asObject(value, field) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalid(`${field} must be an object`);
  }
  return value;
}

function asPositiveInt(value, field, fallback, min = 1) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw invalid(`${field} must be an integer >= ${min}`);
  }
  return value;
}

function asNonNegativeInt(value, field, fallback) {
  return asPositiveInt(value, field, fallback, 0);
}

function validateHttpUrl(value, field, { allowNull = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (allowNull) return null;
    throw invalid(`${field} must be a valid http/https URL`);
  }
  if (typeof value !== 'string') throw invalid(`${field} must be a URL string`);
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw invalid(`${field} is not a valid URL: ${value}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalid(`${field} must use http or https protocol`);
  }
  return value.replace(/\/+$/, '');
}

function normalizeCommand(value, field, baseDir) {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) {
    if (value.length === 0 || !value.every((part) => typeof part === 'string' && part.length > 0)) {
      throw invalid(`${field} must be a non-empty string array`);
    }
    return { argv: [...value], cwd: baseDir, env: {} };
  }
  if (typeof value === 'object') {
    const argv = value.argv;
    if (!Array.isArray(argv) || argv.length === 0 || !argv.every((part) => typeof part === 'string' && part.length > 0)) {
      throw invalid(`${field}.argv must be a non-empty string array`);
    }
    const cwd = typeof value.cwd === 'string' && value.cwd.length > 0
      ? path.resolve(baseDir, value.cwd)
      : baseDir;
    const env = {};
    if (value.env !== undefined && value.env !== null) {
      if (typeof value.env !== 'object' || Array.isArray(value.env)) {
        throw invalid(`${field}.env must be an object`);
      }
      for (const [k, v] of Object.entries(value.env)) {
        if (typeof v !== 'string') throw invalid(`${field}.env.${k} must be a string`);
        env[k] = v;
      }
    }
    return { argv: [...argv], cwd, env };
  }
  throw invalid(`${field} must be null, an argv string array, or { argv, cwd?, env? }`);
}

function normalizeHook(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    return {
      url: validateHttpUrl(value, field),
      body: null,
      timeoutMs: 15000,
    };
  }
  const obj = asObject(value, field);
  return {
    url: validateHttpUrl(obj.url, `${field}.url`),
    body: obj.body !== undefined ? obj.body : null,
    timeoutMs: asPositiveInt(obj.timeoutMs, `${field}.timeoutMs`, 15000),
  };
}

function normalizeWorker(name, raw, baseDir) {
  const obj = asObject(raw, `workers.${name}`);
  const type = obj.type;
  if (typeof type !== 'string' || !VALID_WORKER_TYPES.has(type)) {
    throw invalid(`workers.${name}.type must be one of: comfyui, http, command`);
  }

  const common = {
    name,
    type,
    startCommand: normalizeCommand(obj.startCommand, `workers.${name}.startCommand`, baseDir),
    stopCommand: normalizeCommand(obj.stopCommand, `workers.${name}.stopCommand`, baseDir),
    startTimeoutMs: asPositiveInt(obj.startTimeoutMs, `workers.${name}.startTimeoutMs`, 120000),
    stopTimeoutMs: asPositiveInt(obj.stopTimeoutMs, `workers.${name}.stopTimeoutMs`, 30000),
    pollIntervalMs: asPositiveInt(obj.pollIntervalMs, `workers.${name}.pollIntervalMs`, 1000, 10),
    healthUrl: validateHttpUrl(obj.healthUrl, `workers.${name}.healthUrl`, { allowNull: true }),
    headers: asObject(obj.headers, `workers.${name}.headers`),
  };

  if (type === 'comfyui') {
    const baseUrl = validateHttpUrl(obj.baseUrl, `workers.${name}.baseUrl`);
    return {
      ...common,
      baseUrl,
      healthUrl: common.healthUrl ?? `${baseUrl}/system_stats`,
      freeOnStop: obj.freeOnStop !== false,
      clientId: typeof obj.clientId === 'string' && obj.clientId.length > 0 ? obj.clientId : 'only1gpu',
    };
  }

  if (type === 'http') {
    const submitUrl = validateHttpUrl(obj.submitUrl, `workers.${name}.submitUrl`);
    if (typeof obj.statusUrl !== 'string' || !obj.statusUrl.includes('{jobId}')) {
      throw invalid(`workers.${name}.statusUrl must be a URL template containing {jobId}`);
    }
    const statusUrlProbe = validateHttpUrl(obj.statusUrl.replaceAll('{jobId}', 'probe'), `workers.${name}.statusUrl`);
    void statusUrlProbe;
    return {
      ...common,
      submitUrl,
      statusUrl: obj.statusUrl,
      cancelUrl: typeof obj.cancelUrl === 'string' && obj.cancelUrl.length > 0 ? obj.cancelUrl : null,
      healthUrl: common.healthUrl,
    };
  }

  // command
  const runCommand = normalizeCommand(obj.runCommand, `workers.${name}.runCommand`, baseDir);
  if (!runCommand) {
    throw invalid(`workers.${name}.runCommand is required for type "command"`);
  }
  return {
    ...common,
    runCommand,
    workDir: typeof obj.workDir === 'string' && obj.workDir.length > 0
      ? path.resolve(baseDir, obj.workDir)
      : null,
  };
}

/**
 * Validate and normalize a raw config object.
 * @param {unknown} raw
 * @param {{ baseDir?: string }} [options]
 */
export function normalizeConfig(raw, options = {}) {
  const baseDir = options.baseDir ? path.resolve(options.baseDir) : process.cwd();
  const root = asObject(raw, 'config');

  const dataDirRaw = typeof root.dataDir === 'string' && root.dataDir.trim().length > 0
    ? root.dataDir.trim()
    : './data';
  const dataDir = path.resolve(baseDir, dataDirRaw);

  const listenRaw = asObject(root.listen, 'listen');
  const host = typeof listenRaw.host === 'string' && listenRaw.host.trim().length > 0
    ? listenRaw.host.trim()
    : '127.0.0.1';
  const allowNonLoopback = listenRaw.allowNonLoopback === true;
  if (!allowNonLoopback && !LOOPBACK_HOSTS.has(host)) {
    throw invalid(`listen.host "${host}" is non-loopback; set listen.allowNonLoopback=true to allow it`);
  }
  const port = asNonNegativeInt(listenRaw.port, 'listen.port', 17890);
  if (port > 65535) throw invalid('listen.port must be <= 65535');
  const tokenEnv = typeof listenRaw.tokenEnv === 'string' && listenRaw.tokenEnv.trim().length > 0
    ? listenRaw.tokenEnv.trim()
    : 'ONLY1GPU_TOKEN';
  const tokenFile = typeof listenRaw.tokenFile === 'string' && listenRaw.tokenFile.trim().length > 0
    ? path.resolve(baseDir, listenRaw.tokenFile.trim())
    : path.join(dataDir, 'broker.token');

  const gpuRaw = asObject(root.gpu, 'gpu');
  const probe = typeof gpuRaw.probe === 'string' ? gpuRaw.probe : 'auto';
  if (!VALID_GPU_PROBES.has(probe)) {
    throw invalid('gpu.probe must be one of: auto, nvidia-smi, none');
  }
  const gpu = {
    probe,
    freeThresholdMiB: asNonNegativeInt(gpuRaw.freeThresholdMiB, 'gpu.freeThresholdMiB', 0),
    gateTimeoutMs: asPositiveInt(gpuRaw.gateTimeoutMs, 'gpu.gateTimeoutMs', 60000),
    pollIntervalMs: asPositiveInt(gpuRaw.pollIntervalMs, 'gpu.pollIntervalMs', 1000, 10),
    deviceIndex: asNonNegativeInt(gpuRaw.deviceIndex, 'gpu.deviceIndex', 0),
  };

  const retryRaw = asObject(root.retry, 'retry');
  const retry = {
    maxAttempts: asPositiveInt(retryRaw.maxAttempts, 'retry.maxAttempts', 3),
    backoffMs: asNonNegativeInt(retryRaw.backoffMs, 'retry.backoffMs', 2000),
    jobTimeoutMs: asPositiveInt(retryRaw.jobTimeoutMs, 'retry.jobTimeoutMs', 600000),
    noProgressTimeoutMs: asPositiveInt(retryRaw.noProgressTimeoutMs, 'retry.noProgressTimeoutMs', 180000),
    consecutiveFailuresBeforePause: asPositiveInt(
      retryRaw.consecutiveFailuresBeforePause,
      'retry.consecutiveFailuresBeforePause',
      3,
    ),
  };

  const residentRaw = asObject(root.resident, 'resident');
  if (Object.keys(residentRaw).length === 0) {
    throw invalid('resident configuration is required');
  }
  const residentBaseUrl = validateHttpUrl(residentRaw.baseUrl, 'resident.baseUrl', { allowNull: true });
  const residentHealthUrl = validateHttpUrl(residentRaw.healthUrl, 'resident.healthUrl', { allowNull: true })
    ?? (residentBaseUrl ? `${residentBaseUrl}/health` : null);
  const resident = {
    name: typeof residentRaw.name === 'string' && residentRaw.name.trim().length > 0
      ? residentRaw.name.trim()
      : 'resident',
    baseUrl: residentBaseUrl,
    healthUrl: residentHealthUrl,
    startCommand: normalizeCommand(residentRaw.startCommand, 'resident.startCommand', baseDir),
    stopCommand: normalizeCommand(residentRaw.stopCommand, 'resident.stopCommand', baseDir),
    stopTimeoutMs: asPositiveInt(residentRaw.stopTimeoutMs, 'resident.stopTimeoutMs', 30000),
    startTimeoutMs: asPositiveInt(residentRaw.startTimeoutMs, 'resident.startTimeoutMs', 120000),
    pollIntervalMs: asPositiveInt(residentRaw.pollIntervalMs, 'resident.pollIntervalMs', 500, 10),
    preStopHook: normalizeHook(residentRaw.preStopHook, 'resident.preStopHook'),
    postStartHook: normalizeHook(residentRaw.postStartHook, 'resident.postStartHook'),
  };

  const workersRaw = asObject(root.workers, 'workers');
  const workerNames = Object.keys(workersRaw);
  if (workerNames.length === 0) {
    throw invalid('workers must define at least one worker');
  }
  /** @type {Record<string, ReturnType<typeof normalizeWorker>>} */
  const workers = {};
  for (const name of workerNames) {
    workers[name] = normalizeWorker(name, workersRaw[name], baseDir);
  }

  const defaultWorker = typeof root.defaultWorker === 'string' && root.defaultWorker.length > 0
    ? root.defaultWorker
    : workerNames[0];
  if (!workers[defaultWorker]) {
    throw invalid(`defaultWorker "${defaultWorker}" does not exist in workers`);
  }

  return {
    dataDir,
    dbPath: path.join(dataDir, 'ledger.sqlite'),
    lockPath: path.join(dataDir, 'broker.lock'),
    listen: { host, port, tokenEnv, tokenFile, allowNonLoopback },
    gpu,
    retry,
    resident,
    defaultWorker,
    workers,
  };
}

/**
 * Load and validate a JSON configuration file from disk.
 * @param {string} configPath
 */
export function loadConfig(configPath) {
  if (!configPath || typeof configPath !== 'string') {
    throw invalid('config path is required');
  }
  const resolved = path.resolve(configPath);
  if (!fs.existsSync(resolved)) {
    throw invalid(`config file not found: ${resolved}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    throw invalid(`failed to parse config JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const normalized = normalizeConfig(parsed, { baseDir: path.dirname(resolved) });
  return { ...normalized, configPath: resolved };
}
