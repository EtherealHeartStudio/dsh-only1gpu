import { classifyError, ERROR_CODES, Only1GpuError } from '../../shared/errors.js';

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function extractComfyErrorText(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const parts = [];
  if (typeof payload.error === 'string') parts.push(payload.error);
  else if (payload.error && typeof payload.error === 'object') {
    if (typeof payload.error.message === 'string') parts.push(payload.error.message);
    if (typeof payload.error.details === 'string') parts.push(payload.error.details);
    if (typeof payload.error.type === 'string') parts.push(payload.error.type);
  }
  if (payload.node_errors && typeof payload.node_errors === 'object') {
    for (const [nodeId, nodeErr] of Object.entries(payload.node_errors)) {
      if (nodeErr && typeof nodeErr === 'object' && Array.isArray(nodeErr.errors)) {
        for (const e of nodeErr.errors) {
          parts.push(`node ${nodeId}: ${e?.message ?? ''} ${e?.details ?? ''}`.trim());
        }
      }
    }
  }
  if (payload.status && Array.isArray(payload.status.messages)) {
    for (const msg of payload.status.messages) {
      if (Array.isArray(msg) && msg[0] === 'execution_error' && isPlainObject(msg[1])) {
        parts.push(
          `${msg[1].exception_type ?? ''} ${msg[1].exception_message ?? ''}`.trim(),
        );
      }
    }
  }
  return parts.filter(Boolean).join(' | ');
}

function classifyComfyFailure(text, httpStatus = null) {
  if (/out of memory|cuda.*memory|vram|torch\.OutOfMemoryError/i.test(text)) {
    return new Only1GpuError(ERROR_CODES.OOM, text || 'ComfyUI OOM', { retryable: true });
  }
  if (
    /missing_node_type|does not exist|value_not_in_list|value not in list|missing (?:model|node|checkpoint|lora|vae)|invalid_prompt/i.test(text)
    || /not found in.*folder|unknown class_type/i.test(text)
  ) {
    return new Only1GpuError(ERROR_CODES.MISSING_MODEL_OR_NODE, text || 'Missing model or node', {
      retryable: false,
    });
  }
  if (httpStatus === 400 && /invalid|required input|missing/i.test(text)) {
    return new Only1GpuError(ERROR_CODES.WORKFLOW_INVALID, text || 'Invalid ComfyUI workflow', {
      retryable: false,
    });
  }
  const classified = classifyError(text);
  if (classified.code === ERROR_CODES.INTERNAL_ERROR) {
    return new Only1GpuError(ERROR_CODES.WORKFLOW_ERROR, text || 'ComfyUI execution failed', {
      retryable: true,
    });
  }
  return new Only1GpuError(classified.code, text || 'ComfyUI execution failed', {
    retryable: classified.retryable,
  });
}

function collectOutputs(historyEntry) {
  const outputs = [];
  const rawOutputs = historyEntry?.outputs;
  if (!isPlainObject(rawOutputs)) return outputs;
  const mediaKinds = ['images', 'gifs', 'videos', 'audio'];
  for (const [nodeId, nodeOutput] of Object.entries(rawOutputs)) {
    if (!isPlainObject(nodeOutput)) continue;
    for (const kind of mediaKinds) {
      const list = nodeOutput[kind];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!isPlainObject(item) || typeof item.filename !== 'string') continue;
        outputs.push({
          nodeId,
          kind,
          filename: item.filename,
          subfolder: typeof item.subfolder === 'string' ? item.subfolder : '',
          type: typeof item.type === 'string' ? item.type : 'output',
        });
      }
    }
  }
  return outputs;
}

export function createComfyUiAdapter(workerConfig) {
  const baseUrl = workerConfig.baseUrl;
  const headers = workerConfig.headers ?? {};
  const clientId = workerConfig.clientId ?? 'only1gpu';

  async function jsonFetch(url, init = {}, timeoutMs = 15000) {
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
      const message = err instanceof Error ? err.message : String(err);
      if (err && typeof err === 'object' && err.name === 'AbortError') {
        throw new Only1GpuError(ERROR_CODES.TIMEOUT, `ComfyUI request timed out: ${url}`, {
          retryable: true,
          cause: err,
        });
      }
      throw new Only1GpuError(ERROR_CODES.WORKER_CRASH, `ComfyUI unreachable: ${message}`, {
        retryable: true,
        cause: err,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    type: 'comfyui',
    requiresService: true,

    validateSpec(spec) {
      if (!isPlainObject(spec)) {
        throw new Only1GpuError(
          ERROR_CODES.WORKFLOW_INVALID,
          'ComfyUI payload must be a JSON object in API prompt format',
          { retryable: false },
        );
      }
      if (Array.isArray(spec.nodes) && Array.isArray(spec.links)) {
        throw new Only1GpuError(
          ERROR_CODES.WORKFLOW_INVALID,
          'ComfyUI UI-format workflow (nodes/links arrays) is rejected; export API format instead',
          { retryable: false },
        );
      }
      const entries = Object.entries(spec);
      if (entries.length === 0) {
        throw new Only1GpuError(
          ERROR_CODES.WORKFLOW_INVALID,
          'ComfyUI workflow object is empty',
          { retryable: false },
        );
      }
      for (const [nodeId, node] of entries) {
        if (!isPlainObject(node) || typeof node.class_type !== 'string' || !node.class_type.trim()) {
          throw new Only1GpuError(
            ERROR_CODES.WORKFLOW_INVALID,
            `ComfyUI API node "${nodeId}" must be an object with a non-empty class_type`,
            { retryable: false },
          );
        }
      }
    },

    async submit(spec, context = {}) {
      const { res, data, text } = await jsonFetch(`${baseUrl}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          prompt: spec,
          client_id: `${clientId}:${context.jobId ?? 'job'}`,
        }),
      });

      if (!res.ok || (data && data.error)) {
        const errText = extractComfyErrorText(data) || text || `HTTP ${res.status}`;
        throw classifyComfyFailure(errText, res.status);
      }

      const promptId = data?.prompt_id;
      if (typeof promptId !== 'string' || !promptId) {
        throw new Only1GpuError(
          ERROR_CODES.WORKFLOW_ERROR,
          'ComfyUI /prompt response did not include prompt_id',
          { retryable: true },
        );
      }
      return { workerJobId: promptId };
    },

    async poll(workerJobId) {
      const hist = await jsonFetch(`${baseUrl}/history/${encodeURIComponent(workerJobId)}`);
      if (hist.res.ok && isPlainObject(hist.data) && hist.data[workerJobId]) {
        const entry = hist.data[workerJobId];
        const statusStr = entry?.status?.status_str;
        const hasExecError = Array.isArray(entry?.status?.messages)
          && entry.status.messages.some((m) => Array.isArray(m) && m[0] === 'execution_error');
        if (statusStr === 'error' || hasExecError) {
          const errText = extractComfyErrorText(entry) || 'ComfyUI execution error';
          throw classifyComfyFailure(errText);
        }
        return {
          status: 'succeeded',
          outputs: collectOutputs(entry),
          progress: 1,
        };
      }

      const q = await jsonFetch(`${baseUrl}/queue`);
      if (q.res.ok && isPlainObject(q.data)) {
        const running = Array.isArray(q.data.queue_running) ? q.data.queue_running : [];
        const pending = Array.isArray(q.data.queue_pending) ? q.data.queue_pending : [];
        const inRunning = running.some((item) => Array.isArray(item) && item[1] === workerJobId);
        const inPending = pending.some((item) => Array.isArray(item) && item[1] === workerJobId);
        if (inRunning || inPending) {
          return {
            status: 'running',
            progress: inRunning ? 0.5 : 0,
            active: true,
          };
        }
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
      try {
        await jsonFetch(`${baseUrl}/interrupt`, { method: 'POST' }, 5000);
      } catch {
        // Best-effort interrupt.
      }
      if (workerJobId) {
        try {
          await jsonFetch(
            `${baseUrl}/queue`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ delete: [workerJobId] }),
            },
            5000,
          );
        } catch {
          // Best-effort queue removal.
        }
      }
    },

    async free() {
      try {
        await jsonFetch(
          `${baseUrl}/free`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ unload_models: true, free_memory: true }),
          },
          10000,
        );
      } catch {
        // Optional memory release; ignore if worker is already stopped.
      }
    },
  };
}
