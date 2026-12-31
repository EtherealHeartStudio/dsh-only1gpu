import { classifyError, ERROR_CODES, Only1GpuError } from '../../shared/errors.js';

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function interpolateUrl(template, jobId) {
  return template.replaceAll('{jobId}', encodeURIComponent(String(jobId)));
}

export function createHttpAdapter(workerConfig) {
  const headers = workerConfig.headers ?? {};

  async function requestJson(url, init = {}, timeoutMs = 15000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        ...init,
        headers: { ...headers, ...(init.headers ?? {}) },
        signal: controller.signal,
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      return { res, data, text };
    } catch (err) {
      if (err && typeof err === 'object' && err.name === 'AbortError') {
        throw new Only1GpuError(ERROR_CODES.TIMEOUT, `HTTP worker timed out: ${url}`, {
          retryable: true,
          cause: err,
        });
      }
      throw new Only1GpuError(
        ERROR_CODES.WORKER_CRASH,
        `HTTP worker unreachable: ${err instanceof Error ? err.message : String(err)}`,
        { retryable: true, cause: err },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    type: 'http',
    requiresService: Boolean(workerConfig.startCommand || workerConfig.healthUrl),

    validateSpec(spec) {
      if (!isPlainObject(spec)) {
        throw new Only1GpuError(
          ERROR_CODES.WORKFLOW_INVALID,
          'HTTP worker payload must be a JSON object',
          { retryable: false },
        );
      }
    },

    async submit(spec) {
      const { res, data, text } = await requestJson(workerConfig.submitUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(spec),
      });
      if (!res.ok) {
        const msg = (data && (data.error || data.message)) || text || `HTTP ${res.status}`;
        const classified = classifyError(String(msg));
        const code = res.status >= 400 && res.status < 500 && res.status !== 429 && classified.code === ERROR_CODES.INTERNAL_ERROR
          ? ERROR_CODES.WORKFLOW_INVALID
          : classified.code === ERROR_CODES.INTERNAL_ERROR
            ? ERROR_CODES.WORKFLOW_ERROR
            : classified.code;
        throw new Only1GpuError(code, String(msg), {
          retryable: res.status >= 500 || res.status === 429 || classified.retryable,
        });
      }

      const jobId = data?.jobId ?? data?.id ?? data?.task_id;
      if (!jobId) {
        throw new Only1GpuError(
          ERROR_CODES.WORKFLOW_ERROR,
          'HTTP worker submit response missing jobId/id/task_id',
          { retryable: false },
        );
      }
      return { workerJobId: String(jobId) };
    },

    async poll(workerJobId) {
      const url = interpolateUrl(workerConfig.statusUrl, workerJobId);
      const { res, data, text } = await requestJson(url);
      if (res.status === 404) return { status: 'unknown' };
      if (!res.ok) {
        throw new Only1GpuError(
          ERROR_CODES.TRANSIENT,
          `HTTP worker status returned ${res.status}: ${text.slice(0, 200)}`,
          { retryable: true },
        );
      }

      const rawStatus = String(data?.status ?? '').toLowerCase();
      if (['succeeded', 'completed', 'done', 'ok'].includes(rawStatus)) {
        const outputs = Array.isArray(data?.outputs)
          ? data.outputs
          : data?.output !== undefined
            ? [data.output]
            : [];
        return { status: 'succeeded', outputs, progress: 1 };
      }
      if (['failed', 'error'].includes(rawStatus)) {
        const msg = String(data?.error ?? data?.message ?? 'HTTP worker job failed');
        const c = classifyError(msg);
        throw new Only1GpuError(
          c.code === ERROR_CODES.INTERNAL_ERROR ? ERROR_CODES.WORKFLOW_ERROR : c.code,
          msg,
          { retryable: typeof data?.retryable === 'boolean' ? data.retryable : c.retryable },
        );
      }
      if (['cancelled', 'canceled'].includes(rawStatus)) {
        return { status: 'cancelled' };
      }
      if (['running', 'queued', 'pending', 'processing'].includes(rawStatus)) {
        return {
          status: 'running',
          progress: typeof data?.progress === 'number' ? data.progress : null,
          active: true,
        };
      }
      return { status: 'unknown' };
    },

    async reconcile(workerJobId) {
      try {
        return await this.poll(workerJobId);
      } catch (err) {
        const c = classifyError(err);
        if (c.code === ERROR_CODES.WORKER_CRASH || c.code === ERROR_CODES.TIMEOUT) {
          return { status: 'unknown' };
        }
        return {
          status: 'failed',
          error: err instanceof Only1GpuError
            ? err
            : new Only1GpuError(c.code, err instanceof Error ? err.message : String(err), {
                retryable: c.retryable,
              }),
        };
      }
    },

    async cancel(workerJobId) {
      if (!workerConfig.cancelUrl || !workerJobId) return;
      try {
        await requestJson(
          interpolateUrl(workerConfig.cancelUrl, workerJobId),
          { method: 'POST' },
          5000,
        );
      } catch {
        // Best-effort cancellation.
      }
    },

    async free() {
      // No standard free endpoint for generic HTTP workers.
    },
  };
}
