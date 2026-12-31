import fs from 'node:fs';
import { ERROR_CODES, Only1GpuError } from '../shared/errors.js';

export class BrokerClient {
  /**
   * @param {{
   *   url?: string,
   *   token?: string | null,
   *   tokenFile?: string | null,
   *   tokenEnv?: string,
   *   timeoutMs?: number,
   * }} [options]
   */
  constructor(options = {}) {
    this.url = (options.url ?? 'http://127.0.0.1:17890').replace(/\/+$/, '');
    this.explicitToken = typeof options.token === 'string' && options.token.length > 0 ? options.token : null;
    this.tokenFile = options.tokenFile ?? null;
    this.tokenEnv = options.tokenEnv ?? 'ONLY1GPU_TOKEN';
    this.timeoutMs = options.timeoutMs ?? 600000;
  }

  resolveToken() {
    if (this.explicitToken) return this.explicitToken;
    const fromEnv = process.env[this.tokenEnv];
    if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
      return fromEnv.trim();
    }
    if (this.tokenFile && fs.existsSync(this.tokenFile)) {
      const value = fs.readFileSync(this.tokenFile, 'utf8').trim();
      if (value.length > 0) return value;
    }
    return null;
  }

  async _request(method, route, body = undefined, timeoutMs = 15000) {
    const token = this.resolveToken();
    const headers = { accept: 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(`${this.url}${route}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      throw new Only1GpuError(
        ERROR_CODES.BROKER_UNREACHABLE,
        `Only1GPU broker unreachable at ${this.url}: ${err instanceof Error ? err.message : String(err)}`,
        { retryable: false, cause: err },
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }

    if (!res.ok) {
      const errObj = data?.error;
      const code = typeof errObj?.code === 'string' ? errObj.code : ERROR_CODES.INTERNAL_ERROR;
      const msg = typeof errObj?.message === 'string' ? errObj.message : `Broker HTTP ${res.status}`;
      throw new Only1GpuError(code, msg, {
        retryable: typeof errObj?.retryable === 'boolean' ? errObj.retryable : false,
      });
    }
    return data;
  }

  getStatus() {
    return this._request('GET', '/status', undefined, 10000);
  }

  getLocalStatus() {
    return this._request('GET', '/local/status', undefined, 10000);
  }

  getEvents(limit = 50) {
    return this._request('GET', `/events?limit=${encodeURIComponent(String(limit))}`, undefined, 10000);
  }

  submitBatch(input, { wait = true, timeoutMs } = {}) {
    return this._request(
      'POST',
      '/local/batches',
      { ...input, wait },
      timeoutMs ?? this.timeoutMs,
    );
  }

  getBatch(batchId) {
    return this._request('GET', `/local/batches/${encodeURIComponent(batchId)}`, undefined, 10000);
  }

  cancelBatch(batchId) {
    return this._request('POST', `/local/batches/${encodeURIComponent(batchId)}/cancel`, {}, 15000);
  }

  pause(batchId) {
    return this._request('POST', '/control/pause', batchId ? { batchId } : {}, 15000);
  }

  resume(batchId) {
    return this._request('POST', '/control/resume', batchId ? { batchId } : {}, this.timeoutMs);
  }

  retryJob(jobId) {
    return this._request('POST', '/control/retry', { jobId }, 15000);
  }

  restartService(service, worker) {
    return this._request('POST', '/control/restart', worker ? { service, worker } : { service }, 120000);
  }
}
