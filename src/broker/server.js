import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { classifyError, ERROR_CODES, Only1GpuError } from '../shared/errors.js';

export function ensureBrokerToken(tokenFile, tokenEnvName = 'ONLY1GPU_TOKEN') {
  const fromEnv = process.env[tokenEnvName];
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    return fromEnv.trim();
  }
  const resolved = path.resolve(tokenFile);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  if (fs.existsSync(resolved)) {
    const existing = fs.readFileSync(resolved, 'utf8').trim();
    if (existing.length >= 16) return existing;
  }
  const token = crypto.randomBytes(24).toString('hex');
  const tmp = `${resolved}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, resolved);
  try {
    fs.chmodSync(resolved, 0o600);
  } catch {
    // Windows ignores POSIX chmod modes.
  }
  return token;
}

function tokensEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Only1GpuError(ERROR_CODES.WORKFLOW_INVALID, 'Request body exceeds limit', { retryable: false }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Only1GpuError(ERROR_CODES.WORKFLOW_INVALID, 'Invalid JSON body', { retryable: false }));
      }
    });
    req.on('error', reject);
  });
}

function statusForError(code) {
  switch (code) {
    case ERROR_CODES.UNAUTHORIZED:
      return 401;
    case ERROR_CODES.NOT_FOUND:
      return 404;
    case ERROR_CODES.CONFLICT:
    case ERROR_CODES.LOCK_HELD:
      return 409;
    case ERROR_CODES.CONFIG_INVALID:
    case ERROR_CODES.SPEC_FILE_MISSING:
    case ERROR_CODES.WORKFLOW_INVALID:
    case ERROR_CODES.MISSING_MODEL_OR_NODE:
      return 400;
    default:
      return 500;
  }
}

/**
 * Create localhost HTTP server exposing strictly redacted public status/events,
 * local batch submission endpoints, and allow-listed control routes.
 */
export function createBrokerServer({ broker, token }) {
  const server = http.createServer(async (req, res) => {
    let pathname = '';
    try {
      const auth = req.headers.authorization ?? '';
      const provided = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!tokensEqual(provided, token)) {
        sendJson(res, 401, {
          error: { code: ERROR_CODES.UNAUTHORIZED, message: 'Missing or invalid bearer token' },
        });
        return;
      }

      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = (req.method ?? 'GET').toUpperCase();
      pathname = url.pathname;

      if (method === 'GET' && pathname === '/status') {
        sendJson(res, 200, await broker.getPublicStatus());
        return;
      }

      if (method === 'GET' && pathname === '/local/status') {
        sendJson(res, 200, await broker.getLocalStatus());
        return;
      }

      if (method === 'GET' && pathname === '/events') {
        const limit = Number(url.searchParams.get('limit') ?? '50');
        sendJson(res, 200, { events: broker.getRedactedEvents(limit) });
        return;
      }

      if (method === 'POST' && pathname === '/local/batches') {
        const body = await readJsonBody(req);
        const wait = body.wait !== false;
        if (wait) {
          const summary = await broker.submitAndRunBatch(body);
          sendJson(res, 200, summary);
        } else {
          const created = broker.startBatchAsync(body);
          sendJson(res, 202, created);
        }
        return;
      }

      const batchMatch = /^\/local\/batches\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && batchMatch) {
        const batchId = decodeURIComponent(batchMatch[1]);
        const summary = broker.getBatchLocalSummary(batchId);
        if (!summary) {
          throw new Only1GpuError(ERROR_CODES.NOT_FOUND, `Batch not found: ${batchId}`, {
            retryable: false,
          });
        }
        sendJson(res, 200, summary);
        return;
      }

      const cancelMatch = /^\/local\/batches\/([^/]+)\/cancel$/.exec(pathname);
      if (method === 'POST' && cancelMatch) {
        const batchId = decodeURIComponent(cancelMatch[1]);
        sendJson(res, 200, await broker.cancelBatch(batchId));
        return;
      }

      if (method === 'POST' && pathname === '/control/pause') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await broker.pauseBatch(body.batchId));
        return;
      }

      if (method === 'POST' && pathname === '/control/resume') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await broker.resumeBatch(body.batchId));
        return;
      }

      if (method === 'POST' && pathname === '/control/retry') {
        const body = await readJsonBody(req);
        if (!body.jobId || typeof body.jobId !== 'string') {
          throw new Only1GpuError(ERROR_CODES.CONFIG_INVALID, 'jobId is required', {
            retryable: false,
          });
        }
        sendJson(res, 200, await broker.retryJob(body.jobId));
        return;
      }

      if (method === 'POST' && pathname === '/control/restart') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await broker.restartService({
          service: body.service,
          worker: body.worker,
        }));
        return;
      }

      throw new Only1GpuError(ERROR_CODES.NOT_FOUND, `Route not found: ${method} ${pathname}`, {
        retryable: false,
      });
    } catch (err) {
      const c = classifyError(err);
      const code = err instanceof Only1GpuError ? err.code : c.code;
      const retryable = err instanceof Only1GpuError ? err.retryable : c.retryable;
      const isLocalRoute = pathname.startsWith('/local/');
      sendJson(res, statusForError(code), {
        error: {
          code,
          retryable,
          // Keep raw diagnostic messages strictly on /local/* routes.
          message: isLocalRoute
            ? (err instanceof Error ? err.message : String(err))
            : `Request failed: ${code}`,
        },
      });
    }
  });

  return server;
}
