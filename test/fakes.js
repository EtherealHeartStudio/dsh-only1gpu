import http from 'node:http';

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function send(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function listenRandom(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

function closeServer(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
}

export async function createFakeResidentServer() {
  const state = {
    healthy: true,
    preStopCalls: 0,
    postStartCalls: 0,
    hooks: [],
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/health') {
      send(res, state.healthy ? 200 : 503, { ok: state.healthy });
      return;
    }
    if (url.pathname === '/pre-stop' && req.method === 'POST') {
      state.preStopCalls++;
      state.hooks.push('pre-stop');
      send(res, 200, { ok: true });
      return;
    }
    if (url.pathname === '/post-start' && req.method === 'POST') {
      state.postStartCalls++;
      state.hooks.push('post-start');
      send(res, 200, { ok: true });
      return;
    }
    send(res, 404, { error: 'not found' });
  });

  const url = await listenRandom(server);
  return {
    url,
    state,
    close: () => closeServer(server),
  };
}

export async function createFakeComfyUiServer() {
  let seq = 0;
  const state = {
    healthy: true,
    submits: [],
    interruptCalls: 0,
    freeCalls: 0,
    history: new Map(),
    queueRunning: [],
    queuePending: [],
    /** @type {(spec: any, promptId: string, submitIndex: number) => any} */
    onSubmit: (spec, promptId) => {
      state.history.set(promptId, {
        status: { status_str: 'success', completed: true, messages: [] },
        outputs: {
          '9': {
            images: [{ filename: `${promptId}.png`, subfolder: 'batch', type: 'output' }],
          },
        },
      });
      return { status: 200, body: { prompt_id: promptId } };
    },
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (url.pathname === '/system_stats' && req.method === 'GET') {
      send(res, state.healthy ? 200 : 503, { system: { ram_free: 1 } });
      return;
    }

    if (url.pathname === '/prompt' && req.method === 'POST') {
      const body = await readJson(req);
      const promptId = `p_${++seq}`;
      state.submits.push({ promptId, prompt: body.prompt, clientId: body.client_id });
      const result = state.onSubmit(body.prompt, promptId, state.submits.length);
      send(res, result.status ?? 200, result.body ?? { prompt_id: promptId });
      return;
    }

    if (url.pathname === '/queue' && req.method === 'GET') {
      send(res, 200, {
        queue_running: state.queueRunning,
        queue_pending: state.queuePending,
      });
      return;
    }

    if (url.pathname === '/queue' && req.method === 'POST') {
      const body = await readJson(req);
      if (Array.isArray(body.delete)) {
        const del = new Set(body.delete);
        state.queuePending = state.queuePending.filter((item) => !del.has(item[1]));
      }
      send(res, 200, { ok: true });
      return;
    }

    if (url.pathname.startsWith('/history/') && req.method === 'GET') {
      const promptId = decodeURIComponent(url.pathname.slice('/history/'.length));
      if (state.history.has(promptId)) {
        send(res, 200, { [promptId]: state.history.get(promptId) });
      } else {
        send(res, 200, {});
      }
      return;
    }

    if (url.pathname === '/interrupt' && req.method === 'POST') {
      state.interruptCalls++;
      state.queueRunning = [];
      send(res, 200, { ok: true });
      return;
    }

    if (url.pathname === '/free' && req.method === 'POST') {
      state.freeCalls++;
      send(res, 200, { ok: true });
      return;
    }

    send(res, 404, { error: 'not found' });
  });

  const url = await listenRandom(server);
  return {
    url,
    state,
    close: () => closeServer(server),
  };
}

export async function createFakeHttpWorkerServer() {
  let seq = 0;
  const state = {
    submits: [],
    cancels: [],
    jobs: new Map(),
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (url.pathname === '/health' && req.method === 'GET') {
      send(res, 200, { ok: true });
      return;
    }
    if (url.pathname === '/jobs' && req.method === 'POST') {
      const body = await readJson(req);
      const id = `hw_${++seq}`;
      state.submits.push({ id, body });
      state.jobs.set(id, {
        status: 'succeeded',
        outputs: [{ result: `done:${body.tag ?? id}` }],
      });
      send(res, 202, { jobId: id });
      return;
    }
    const statusMatch = /^\/jobs\/([^/]+)$/.exec(url.pathname);
    if (statusMatch && req.method === 'GET') {
      const id = decodeURIComponent(statusMatch[1]);
      if (!state.jobs.has(id)) {
        send(res, 404, { error: 'missing' });
        return;
      }
      send(res, 200, state.jobs.get(id));
      return;
    }
    const cancelMatch = /^\/jobs\/([^/]+)\/cancel$/.exec(url.pathname);
    if (cancelMatch && req.method === 'POST') {
      const id = decodeURIComponent(cancelMatch[1]);
      state.cancels.push(id);
      state.jobs.set(id, { status: 'cancelled' });
      send(res, 200, { ok: true });
      return;
    }
    send(res, 404, { error: 'not found' });
  });

  const url = await listenRandom(server);
  return {
    url,
    state,
    close: () => closeServer(server),
  };
}

export class FakeGpuProbe {
  constructor(initialFreeMiB = 22000, totalMiB = 24576) {
    this.freeMiB = initialFreeMiB;
    this.totalMiB = totalMiB;
    this.gateChecks = [];
  }

  async sample() {
    return {
      available: true,
      probe: 'nvidia-smi',
      name: 'FAKE-GPU-SECRET-NAME',
      totalMiB: this.totalMiB,
      freeMiB: this.freeMiB,
      usedMiB: Math.max(0, this.totalMiB - this.freeMiB),
    };
  }

  async waitUntilFree(thresholdMiB) {
    this.gateChecks.push({ thresholdMiB, freeMiB: this.freeMiB });
    return this.sample();
  }
}

export class FakeProcessController {
  constructor({ residentServer, comfyServer } = {}) {
    this.events = [];
    this.managedKeys = new Set();
    this.residentServer = residentServer ?? null;
    this.comfyServer = comfyServer ?? null;
  }

  isManaged(key) {
    return this.managedKeys.has(key);
  }

  async isHealthy(service) {
    if (service.healthUrl) {
      try {
        const res = await fetch(service.healthUrl);
        return res.ok;
      } catch {
        return false;
      }
    }
    return true;
  }

  async start(key, service, options = {}) {
    this.events.push(`start:${key}`);
    this.managedKeys.add(key);
    if (key === 'resident' && this.residentServer) {
      this.residentServer.state.healthy = true;
    }
    if (key.startsWith('worker:') && this.comfyServer) {
      this.comfyServer.state.healthy = true;
    }
    if (options.runPostStartHook && service.postStartHook) {
      await fetch(service.postStartHook.url, { method: 'POST' });
    }
    return { started: true, alreadyHealthy: false };
  }

  async stop(key, service, options = {}) {
    this.events.push(`stop:${key}`);
    if (options.runPreStopHook && service.preStopHook) {
      await fetch(service.preStopHook.url, { method: 'POST' });
    }
    this.managedKeys.delete(key);
    if (key === 'resident' && this.residentServer) {
      this.residentServer.state.healthy = false;
    }
    if (key.startsWith('worker:') && this.comfyServer) {
      this.comfyServer.state.healthy = false;
    }
    return { stopped: true };
  }
}
