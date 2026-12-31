import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import * as plugin from '../index.js';
import { runDoctor } from '../src/plugin/doctor.js';
import { SessionModeStore } from '../src/plugin/session-modes.js';
import { BrokerSupervisor } from '../src/plugin/supervisor.js';

function createFakeAgent(sessionId, { origin = 'user' } = {}) {
  const ownTools = new Map();
  const restrictions = [];
  const ctx = {
    tools: {
      register(spec) {
        ownTools.set(spec.name, spec);
        return () => ownTools.delete(spec.name);
      },
      restrict(filter) {
        const entry = { filter, active: true };
        restrictions.push(entry);
        return () => {
          entry.active = false;
        };
      },
    },
    get(svc) {
      if (svc === 'tools') return ctx.tools;
      return undefined;
    },
  };
  return {
    session: { id: sessionId, header: { origin } },
    ctx,
    _ownTools: ownTools,
    _activeRestrictions: () => restrictions.filter((r) => r.active),
  };
}

function createFakeHostCtx({ agents = [], configEditor = undefined } = {}) {
  const agentMap = new Map(agents.map((a) => [a.session.id, a]));
  const listeners = new Map();
  const routes = new Map();
  const promptSections = new Map();
  const disposers = [];
  const services = new Map();

  const ctx = {
    fiber: { entry: { id: 'only1gpu', name: 'dsh-only1gpu' } },
    tools: {
      register() {
        throw new Error('dsh-only1gpu must not register global tools by default');
      },
    },
    agents: {
      list: () => [...agentMap.values()],
      get: (id) => agentMap.get(id),
    },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route);
          return async () => {
            routes.delete(route.path);
          };
        },
      },
    },
    systemPrompt: {
      section(def) {
        promptSections.set(def.name, def);
        return () => promptSections.delete(def.name);
      },
    },
    provide(name) {
      if (!services.has(name)) services.set(name, undefined);
    },
    set(name, val) {
      services.set(name, val);
    },
    get(name) {
      if (name === 'agents') return ctx.agents;
      if (name === 'tools') return ctx.tools;
      if (name === 'connection') return ctx.connection;
      if (name === 'systemPrompt') return ctx.systemPrompt;
      if (name === 'configEditor') return configEditor;
      return services.get(name);
    },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(handler);
      return () => {
        const arr = listeners.get(event) ?? [];
        const idx = arr.indexOf(handler);
        if (idx >= 0) arr.splice(idx, 1);
      };
    },
    emit(event, payload) {
      for (const h of listeners.get(event) ?? []) h(payload);
    },
    inject(_deps, cb) {
      cb(ctx);
    },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
    },
    disposeAll() {
      for (const d of disposers.splice(0).reverse()) d();
    },
    _routes: routes,
    _promptSections: promptSections,
    _addAgent(agent) {
      agentMap.set(agent.session.id, agent);
      ctx.emit('agent/created', { agent });
    },
  };
  return ctx;
}

function makeFakeClient(calls) {
  return {
    url: 'http://127.0.0.1:17890',
    tokenFile: null,
    getStatus: async () => {
      calls.push(['status']);
      return { state: 'RESIDENT_READY', gpu: { available: true, freeMiB: 20000, totalMiB: 24576, usedMiB: 4576 } };
    },
    getEvents: async (limit) => {
      calls.push(['events', limit]);
      return { events: [{ id: 1, code: 'BROKER_READY', state: 'RESIDENT_READY', meta: {} }] };
    },
    submitBatch: async (args, opts) => {
      calls.push(['submit', args, opts]);
      return { id: 'b_123', status: 'succeeded', residentRestored: true };
    },
    getBatch: async (batchId) => {
      calls.push(['batch', batchId]);
      return { id: batchId, status: 'succeeded' };
    },
    cancelBatch: async (batchId) => {
      calls.push(['cancel', batchId]);
      return { ok: true, batchId, status: 'cancelled' };
    },
    pause: async (batchId) => {
      calls.push(['pause', batchId]);
      return { ok: true, status: 'paused' };
    },
    resume: async (batchId) => {
      calls.push(['resume', batchId]);
      return { ok: true, status: 'succeeded' };
    },
    retryJob: async (jobId) => {
      calls.push(['retry', jobId]);
      return { ok: true, jobId };
    },
    restartService: async (service, worker) => {
      calls.push(['restart', service, worker]);
      return { ok: true, service };
    },
  };
}

function writeTempBrokerConfig(dir) {
  const cfgPath = path.join(dir, 'broker.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    dataDir: path.join(dir, 'data'),
    listen: { host: '127.0.0.1', port: 17999 },
    gpu: { probe: 'none', freeThresholdMiB: 0 },
    resident: { name: 'mock-llm', baseUrl: 'http://127.0.0.1:18080' },
    defaultWorker: 'w',
    workers: { w: { type: 'comfyui', baseUrl: 'http://127.0.0.1:18188' } },
  }), 'utf8');
  return cfgPath;
}

test('SessionModeStore persists off/monitor/local atomically and rejects invalid modes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'o1g-modes-'));
  try {
    const file = path.join(tmpDir, 'modes.json');
    const store = new SessionModeStore(file);
    assert.equal(store.get('s1'), 'off');
    store.set('s1', 'monitor');
    store.set('s2', 'local');
    assert.throws(() => store.set('s3', 'invalid'), RangeError);

    const reloaded = new SessionModeStore(file);
    assert.equal(reloaded.get('s1'), 'monitor');
    assert.equal(reloaded.get('s2'), 'local');
    reloaded.set('s1', 'off');
    assert.equal(new SessionModeStore(file).get('s1'), 'off');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('dynamic per-session mode switches off -> monitor -> local -> off and cleans up on plugin unload', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'o1g-scope-'));
  try {
    const calls = [];
    const agentA = createFakeAgent('sess-a');
    const agentB = createFakeAgent('sess-b');
    const subagent = createFakeAgent('sess-sub', { origin: 'subagent' });
    const ctx = createFakeHostCtx({ agents: [agentA, agentB, subagent] });

    plugin.apply(ctx, {
      client: makeFakeClient(calls),
      sessionModesPath: path.join(tmpDir, 'modes.json'),
      autoStartOnApply: false,
    });

    // Default: off everywhere, zero global tools registered.
    assert.equal(agentA._ownTools.size, 0);
    assert.equal(agentA._activeRestrictions().length, 0);
    assert.equal(agentB._ownTools.size, 0);

    const modeRoute = ctx._routes.get('/api/only1gpu/session-mode');
    assert.ok(modeRoute);

    // Switch session A -> monitor: inherited tools restricted to [], only 3 monitor tools registered.
    const r1 = await modeRoute.fetch(new Request('http://localhost/api/only1gpu/session-mode', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'sess-a', mode: 'monitor' }),
    }));
    assert.equal(r1.status, 200);
    assert.deepEqual([...agentA._ownTools.keys()].sort(), ['gpu_control', 'gpu_events', 'gpu_setup_pair', 'gpu_status']);
    assert.equal(agentA._activeRestrictions().length, 1);
    assert.deepEqual(agentA._activeRestrictions()[0].filter, { allow: [] });
    // Session B and subagent remain untouched.
    assert.equal(agentB._ownTools.size, 0);
    assert.equal(agentB._activeRestrictions().length, 0);
    assert.equal(subagent._ownTools.size, 0);

    // System prompt section reflects session mode.
    const promptSection = ctx._promptSections.get('only1gpu:mode');
    assert.ok(promptSection);
    assert.match(promptSection.text({ agent: agentA }), /云端监控/);
    assert.equal(promptSection.text({ agent: agentB }), '');

    // Control route blocks hard cancel in monitor mode without confirmCancel.
    const ctrlRoute = ctx._routes.get('/api/only1gpu/control');
    const blockedCancel = await ctrlRoute.fetch(new Request('http://localhost/api/only1gpu/control', {
      method: 'POST',
      body: JSON.stringify({ action: 'cancel', sessionId: 'sess-a', batchId: 'b_1' }),
    }));
    assert.equal(blockedCancel.status, 403);

    // Switch session A -> local: restriction lifted, 4 local tools registered.
    await modeRoute.fetch(new Request('http://localhost/api/only1gpu/session-mode', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'sess-a', mode: 'local' }),
    }));
    assert.equal(agentA._activeRestrictions().length, 0);
    assert.deepEqual(
      [...agentA._ownTools.keys()].sort(),
      ['gpu_batch_cancel', 'gpu_batch_status', 'gpu_setup_pair', 'gpu_status', 'gpu_submit_batch'],
    );
    assert.match(promptSection.text({ agent: agentA }), /本地执行/);

    // Unload plugin: all tools, restrictions, prompt sections, and routes cleaned up.
    ctx.disposeAll();
    assert.equal(agentA._ownTools.size, 0);
    assert.equal(agentA._activeRestrictions().length, 0);
    assert.equal(ctx._promptSections.size, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BrokerSupervisor auto-starts when configured, refuses busy stop without force, and flags config changes while running', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'o1g-sup-'));
  try {
    const cfgPath = writeTempBrokerConfig(tmpDir);
    let brokerState = 'RESIDENT_READY';
    let stopCalls = 0;

    const fakeStarter = async () => ({
      url: 'http://127.0.0.1:17999',
      token: 'fake-token-1234567890',
      config: { listen: { tokenFile: path.join(tmpDir, 'data', 'broker.token'), tokenEnv: 'ONLY1GPU_TOKEN' } },
      broker: { getPublicStatus: async () => ({ state: brokerState, activeBatch: brokerState === 'RUNNING_BATCH' ? { id: 'b_9', progressRatio: 0.5 } : null }) },
      stop: async () => {
        stopCalls++;
      },
    });
    const unreachableClient = () => ({
      getStatus: async () => {
        throw new Error('offline');
      },
    });

    // Unconfigured skips auto-start.
    const unconfigured = new BrokerSupervisor({
      settings: { configPath: '', autoManageBroker: true },
      serviceStarter: fakeStarter,
      clientFactory: unreachableClient,
    });
    assert.equal((await unconfigured.ensureAutoStarted()).action, 'skipped');

    // Configured starts automatically.
    const sup = new BrokerSupervisor({
      settings: { configPath: cfgPath, autoManageBroker: true },
      serviceStarter: fakeStarter,
      clientFactory: unreachableClient,
    });
    assert.equal((await sup.ensureAutoStarted()).action, 'started');
    assert.equal(sup.isManaged(), true);

    // Changing config while running asks for stop confirmation.
    const planIdle = await sup.planConfigChange({ configPath: '', autoManageBroker: false });
    assert.equal(planIdle.needsStopConfirm, true);
    assert.equal(planIdle.broker.busy, false);

    // Busy broker refuses non-forced stop and reports busy in plan.
    brokerState = 'RUNNING_BATCH';
    const busyStop = await sup.stop({ force: false });
    assert.equal(busyStop.ok, false);
    assert.equal(busyStop.busy, true);
    assert.equal(stopCalls, 0);

    const planBusy = await sup.planConfigChange({ configPath: '', autoManageBroker: false });
    assert.equal(planBusy.needsStopConfirm, true);
    assert.equal(planBusy.broker.busy, true);

    // Forced stop succeeds.
    const forcedStop = await sup.stop({ force: true });
    assert.equal(forcedStop.ok, true);
    assert.equal(stopCalls, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/only1gpu/config prompts before stopping running broker, supports saveOnly and confirmStopBroker', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'o1g-cfg-route-'));
  try {
    const cfgPath = writeTempBrokerConfig(tmpDir);
    const savedConfigs = [];
    let stopCalls = 0;

    const fakeEditor = {
      async edit(_entry, fn) {
        savedConfigs.push(fn({}));
      },
    };
    const sup = new BrokerSupervisor({
      settings: { configPath: cfgPath, autoManageBroker: true },
      serviceStarter: async () => ({
        url: 'http://127.0.0.1:17999',
        token: 'tok-1234567890123456',
        config: { listen: { tokenFile: path.join(tmpDir, 't'), tokenEnv: 'ONLY1GPU_TOKEN' } },
        broker: { getPublicStatus: async () => ({ state: 'RESIDENT_READY' }) },
        stop: async () => {
          stopCalls++;
        },
      }),
      clientFactory: () => ({
        getStatus: async () => {
          throw new Error('offline');
        },
      }),
    });
    await sup.start();

    const ctx = createFakeHostCtx({ configEditor: fakeEditor });
    plugin.apply(ctx, {
      supervisor: sup,
      sessionModesPath: path.join(tmpDir, 'modes.json'),
      autoStartOnApply: false,
    });

    const cfgRoute = ctx._routes.get('/api/only1gpu/config');
    // 1. Plain change while running -> 409 needsStopConfirm, nothing saved or stopped.
    const rConfirm = await cfgRoute.fetch(new Request('http://localhost/api/only1gpu/config', {
      method: 'POST',
      body: JSON.stringify({ configPath: '', autoManageBroker: false }),
    }));
    assert.equal(rConfirm.status, 409);
    const confirmBody = await rConfirm.json();
    assert.equal(confirmBody.needsStopConfirm, true);
    assert.equal(stopCalls, 0);
    assert.equal(savedConfigs.length, 0);

    // 2. saveOnly saves without stopping broker.
    const rSaveOnly = await cfgRoute.fetch(new Request('http://localhost/api/only1gpu/config', {
      method: 'POST',
      body: JSON.stringify({ configPath: '', autoManageBroker: false, saveOnly: true }),
    }));
    assert.equal(rSaveOnly.status, 200);
    const saveOnlyBody = await rSaveOnly.json();
    assert.equal(saveOnlyBody.restartPending, true);
    assert.equal(stopCalls, 0);
    assert.equal(savedConfigs.length, 1);

    // 3. confirmStopBroker stops broker first, then saves.
    const rConfirmed = await cfgRoute.fetch(new Request('http://localhost/api/only1gpu/config', {
      method: 'POST',
      body: JSON.stringify({ configPath: '', autoManageBroker: false, confirmStopBroker: true }),
    }));
    assert.equal(rConfirmed.status, 200);
    assert.equal(stopCalls, 1);
    assert.equal(savedConfigs.length, 2);

    ctx.disposeAll();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('client.js registers all four DSH UI slots with zero forbidden @deepseek-ai imports', () => {
  const clientCode = fs.readFileSync(path.resolve(process.cwd(), 'client.js'), 'utf8');
  assert.doesNotMatch(clientCode, /\.o1g-btn-primary\{[^}]*color:#fff/);
  assert.doesNotMatch(clientCode, /\.o1g-btn-danger-solid\{[^}]*color:#fff/);
  assert.doesNotMatch(clientCode, /\.o1g-switch-thumb\{[^}]*background:#fff/);
  assert.match(clientCode, /\.o1g-btn-primary\{[^}]*--dsw-alias-button-primary-fill[^}]*--dsw-alias-label-primary-foreground/);
  let registered = null;
  const requiredModules = [];
  const registeredSlots = [];
  const cleanups = [];
  const fakeStyleEl = { id: '', textContent: '', remove() {} };

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(mod) {
          registered = mod;
        },
      },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
    },
    document: {
      getElementById: () => null,
      createElement: () => fakeStyleEl,
      head: { appendChild() {} },
    },
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };

  vm.runInNewContext(clientCode, sandbox);
  assert.equal(registered?.id, 'dsh-only1gpu');

  const fakeReact = {
    createElement: () => null,
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: () => ({ current: null }),
  };

  const clientPlugin = registered.factory((name) => {
    requiredModules.push(name);
    if (name === 'react') return fakeReact;
    throw new Error(`Unexpected client require: ${name}`);
  });

  assert.deepEqual(requiredModules, ['react']);
  assert.deepEqual(Array.from(clientPlugin.inject), ['slots']);

  const clientCtx = {
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') cleanups.push(d);
    },
    slots: {
      inject(_name, cb) {
        cb();
      },
      register(opts, comp) {
        registeredSlots.push({ opts, comp });
        return () => {};
      },
    },
  };

  clientPlugin.apply(clientCtx);
  assert.deepEqual(
    registeredSlots.map((s) => s.opts.name).sort(),
    [
      'conversation.input.model.options',
      'conversation.input.model.pane',
      'conversation.session.header.actions',
      'plugins.bundle.config',
    ],
  );
  assert.equal(registeredSlots.find((s) => s.opts.name === 'conversation.input.model.pane').opts.key, 'only1gpu');
  assert.equal(registeredSlots.find((s) => s.opts.name === 'plugins.bundle.config').opts.key, 'dsh-only1gpu');
  assert.ok(cleanups.length >= 1);
  for (const fn of cleanups) fn();
});

test('doctor inspects cordis.patch.yml for auxiliary-model, default model, and session-log-deepseek', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'only1gpu-doc-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'cordis.patch.yml'),
      [
        '- id: agent-default-model',
        '  name: "@deepseek-ai/dsh-agent-default-model"',
        '  config:',
        '    model: cloud-provider/some-model',
        '- id: auxiliary-model',
        '  name: "@deepseek-ai/dsh-auxiliary-model"',
        '  config:',
        '    model: automatic',
      ].join('\n'),
      'utf8',
    );
    const fakeClient = {
      url: 'http://127.0.0.1:17890',
      tokenFile: null,
      getStatus: async () => ({ state: 'IDLE' }),
    };

    const warnReport = await runDoctor({ profilePath: tmpDir, client: fakeClient });
    const warnCodes = warnReport.dshPrivacy.findings.map((f) => f.code);
    assert.equal(warnCodes.includes('AUXILIARY_MODEL_AUTOMATIC'), true);
    assert.equal(warnCodes.includes('DEFAULT_MODEL_NON_LOCAL'), true);
    assert.equal(warnCodes.includes('SESSION_LOG_DEEPSEEK_NOT_DISABLED'), true);

    fs.writeFileSync(
      path.join(tmpDir, 'cordis.patch.yml'),
      [
        '- id: agent-default-model',
        '  name: "@deepseek-ai/dsh-agent-default-model"',
        '  config:',
        '    provider: local-llm',
        '    model: my-local-model',
        '- id: auxiliary-model',
        '  name: "@deepseek-ai/dsh-auxiliary-model"',
        '  config:',
        '    model: automatic',
        '    candidates: []',
        '- id: auxiliary-model-session-title',
        '  name: "@deepseek-ai/dsh-auxiliary-model/slot"',
        '  config:',
        '    model: primary',
        '- id: session-log-deepseek',
        '  name: "@deepseek-ai/dsh-session-log-deepseek"',
        '  disabled: true',
      ].join('\n'),
      'utf8',
    );
    const cleanReport = await runDoctor({ profilePath: tmpDir, client: fakeClient });
    assert.deepEqual(cleanReport.dshPrivacy.findings, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Host plugin never reads agents, systemPrompt, connection, or agent.ctx.tools without inject (Cordis guard)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'o1g-inject-guard-'));
  try {
    const routes = new Map();
    const promptSections = new Map();
    const ownTools = new Map();
    const listeners = new Map();
    const disposers = [];

    const agentTools = {
      register(spec) {
        ownTools.set(spec.name, spec);
        return () => ownTools.delete(spec.name);
      },
      restrict() {
        return () => {};
      },
    };
    const strictAgentCtx = {
      get(svc) {
        if (svc === 'tools') return agentTools;
        return undefined;
      },
    };
    Object.defineProperty(strictAgentCtx, 'tools', {
      get() {
        throw new Error('cannot get property "tools" without inject');
      },
    });
    const agent = {
      session: { id: 'sess-strict', header: { origin: 'user' } },
      ctx: strictAgentCtx,
    };

    const services = {
      agents: { list: () => [agent], get: (id) => (id === 'sess-strict' ? agent : undefined) },
      systemPrompt: {
        section(def) {
          promptSections.set(def.name, def);
          return () => promptSections.delete(def.name);
        },
      },
      connection: {
        fetch: {
          register(route) {
            routes.set(route.path, route);
            return async () => { routes.delete(route.path); };
          },
        },
      },
    };

    const makeScopedCtx = (allowed) => {
      const scoped = {
        get(name) {
          return services[name];
        },
        provide() {},
        set() {},
        on(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
          return () => {};
        },
        inject(deps, cb) {
          cb(makeScopedCtx(new Set([...allowed, ...deps])));
        },
        effect(fn) {
          const d = fn();
          if (typeof d === 'function') disposers.push(d);
        },
      };
      for (const prop of ['agents', 'systemPrompt', 'connection']) {
        Object.defineProperty(scoped, prop, {
          get() {
            if (!allowed.has(prop)) {
              throw new Error(`cannot get property "${prop}" without inject`);
            }
            return services[prop];
          },
        });
      }
      return scoped;
    };

    const rootCtx = makeScopedCtx(new Set(['tools']));
    plugin.apply(rootCtx, {
      client: makeFakeClient([]),
      sessionModesPath: path.join(tmpDir, 'modes.json'),
      autoStartOnApply: false,
    });

    assert.equal(routes.has('/api/only1gpu/session-mode'), true);
    assert.equal(promptSections.has('only1gpu:mode'), true);

    const res = await routes.get('/api/only1gpu/session-mode').fetch(
      new Request('http://localhost/api/only1gpu/session-mode', {
        method: 'POST',
        body: JSON.stringify({ sessionId: 'sess-strict', mode: 'monitor' }),
      }),
    );
    assert.equal(res.status, 200);
    assert.deepEqual([...ownTools.keys()].sort(), ['gpu_control', 'gpu_events', 'gpu_setup_pair', 'gpu_status']);

    for (const d of disposers.reverse()) d();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SessionModeStore supports v1 migration, symmetric 1-to-1 pairing, and rejects invalid pairs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'o1g-pair-store-'));
  try {
    const file = path.join(tmpDir, 'modes.json');
    // Seed legacy v1 flat format.
    fs.writeFileSync(file, JSON.stringify({ 'legacy-mon': 'monitor', 'legacy-loc': 'local' }), 'utf8');
    const store = new SessionModeStore(file);
    assert.equal(store.get('legacy-mon'), 'monitor');
    assert.equal(store.get('legacy-loc'), 'local');
    assert.equal(store.getPairId('legacy-mon'), null);

    store.set('mon-2', 'monitor');
    store.set('loc-2', 'local');

    // Invalid pair attempts.
    assert.equal(store.pair('legacy-mon', 'legacy-mon').code, 'PAIR_SELF');
    assert.equal(store.pair('unseen', 'legacy-loc').code, 'PAIR_SELF_OFF');
    assert.equal(store.pair('legacy-mon', 'off-id').code, 'PAIR_TARGET_OFF');
    assert.equal(store.pair('legacy-mon', 'mon-2').code, 'PAIR_MODE_CONFLICT');

    // Valid symmetric pair.
    assert.equal(store.pair('legacy-mon', 'legacy-loc').ok, true);
    assert.equal(store.getPairId('legacy-mon'), 'legacy-loc');
    assert.equal(store.getPairId('legacy-loc'), 'legacy-mon');

    // Exclusivity: neither side can pair with a third session.
    assert.equal(store.pair('legacy-mon', 'loc-2').code, 'PAIR_ALREADY_PAIRED');
    assert.equal(store.pair('mon-2', 'legacy-loc').code, 'PAIR_TARGET_BUSY');

    // Persistence across reload (v2 format).
    const reloaded = new SessionModeStore(file);
    assert.equal(reloaded.getPairId('legacy-mon'), 'legacy-loc');
    assert.equal(reloaded.getPairId('legacy-loc'), 'legacy-mon');

    // Toggling off preserves pairId so partner detects PAIR_TARGET_OFF; toggling back restores it.
    reloaded.set('legacy-loc', 'off');
    assert.equal(reloaded.get('legacy-loc'), 'off');
    assert.equal(reloaded.getPairId('legacy-mon'), 'legacy-loc');
    reloaded.set('legacy-loc', 'local');
    assert.equal(reloaded.getPairId('legacy-loc'), 'legacy-mon');

    // Unpair clears both sides.
    const unpairRes = reloaded.unpair('legacy-mon');
    assert.equal(unpairRes.ok, true);
    assert.equal(unpairRes.clearedPartnerId, 'legacy-loc');
    assert.equal(reloaded.getPairId('legacy-mon'), null);
    assert.equal(reloaded.getPairId('legacy-loc'), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('multi-project 1-to-1 session pairs isolate wake_local, redact partner ID from model, and report broken/offline states', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'o1g-pair-routes-'));
  try {
    const woke = [];
    const makeWakeableAgent = (id) => {
      const a = createFakeAgent(id);
      a.followup = (msg) => woke.push({ sessionId: id, msg });
      return a;
    };

    const monA = makeWakeableAgent('mon-proj-a');
    const locA = makeWakeableAgent('loc-proj-a');
    const monB = makeWakeableAgent('mon-proj-b');
    const locB = makeWakeableAgent('loc-proj-b');
    const monUnpaired = makeWakeableAgent('mon-unpaired');

    const ctx = createFakeHostCtx({ agents: [monA, locA, monB, locB, monUnpaired] });
    plugin.apply(ctx, {
      client: makeFakeClient([]),
      sessionModesPath: path.join(tmpDir, 'modes.json'),
      autoStartOnApply: false,
    });

    const modeRoute = ctx._routes.get('/api/only1gpu/session-mode');
    const pairRoute = ctx._routes.get('/api/only1gpu/session-pair');
    const stateRoute = ctx._routes.get('/api/only1gpu/state');
    const ctrlRoute = ctx._routes.get('/api/only1gpu/control');

    for (const [id, mode] of [
      ['mon-proj-a', 'monitor'],
      ['loc-proj-a', 'local'],
      ['mon-proj-b', 'monitor'],
      ['loc-proj-b', 'local'],
      ['mon-unpaired', 'monitor'],
    ]) {
      const r = await modeRoute.fetch(new Request('http://localhost/api/only1gpu/session-mode', {
        method: 'POST',
        body: JSON.stringify({ sessionId: id, mode }),
      }));
      assert.equal(r.status, 200);
    }

    // Pairing with non-existent session fails with 409.
    const rMissing = await pairRoute.fetch(new Request('http://localhost/api/only1gpu/session-pair', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'mon-proj-a', partnerSessionId: 'ghost-session' }),
    }));
    assert.equal(rMissing.status, 409);
    assert.equal((await rMissing.json()).code, 'PAIR_TARGET_NOT_FOUND');

    // Pair Project A and Project B independently.
    const pA = await pairRoute.fetch(new Request('http://localhost/api/only1gpu/session-pair', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'mon-proj-a', partnerSessionId: 'loc-proj-a' }),
    }));
    assert.equal(pA.status, 200);
    assert.equal((await pA.json()).pair.status, 'paired_online');

    const pB = await pairRoute.fetch(new Request('http://localhost/api/only1gpu/session-pair', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'mon-proj-b', partnerSessionId: 'loc-proj-b' }),
    }));
    assert.equal(pB.status, 200);

    // Local UI state exposes partnerSessionId; model-facing gpu_status redacts it!
    const stateA = await (await stateRoute.fetch(new Request('http://localhost/api/only1gpu/state?sessionId=mon-proj-a'))).json();
    assert.equal(stateA.pair.status, 'paired_online');
    assert.equal(stateA.pair.partnerSessionId, 'loc-proj-a');
    assert.deepEqual(stateA.peers, { localSessions: 2, monitorSessions: 3 });

    const modelStatusA = await monA._ownTools.get('gpu_status').execute({});
    assert.equal(modelStatusA.pair.status, 'paired_online');
    assert.equal('partnerSessionId' in modelStatusA.pair, false);
    assert.deepEqual(modelStatusA.peers, { localSessions: 2, monitorSessions: 3 });

    // wake_local from monA wakes ONLY locA (never locB); earlier followups are one-time onboarding notices.
    const wakeResA = await monA._ownTools.get('gpu_control').execute({ action: 'wake_local', batchId: 'b_abc1' });
    assert.equal(wakeResA.ok, true);
    assert.equal(wakeResA.woken, 1);
    const onboardingFollowups = woke.filter((x) => x.msg.source.summary === 'pair_onboarding');
    const wakeFollowups = woke.filter((x) => x.msg.source.summary === 'wake_local');
    assert.equal(onboardingFollowups.length, 5);
    assert.deepEqual(wakeFollowups.map((x) => x.sessionId), ['loc-proj-a']);
    assert.match(wakeFollowups[0].msg.content[0].text, /b_abc1/);

    // wake_local from unpaired monitor fails cleanly.
    const wakeResU = await monUnpaired._ownTools.get('gpu_control').execute({ action: 'wake_local' });
    assert.equal(wakeResU.ok, false);
    assert.equal(wakeResU.woken, 0);
    assert.equal(wakeResU.reason, 'UNPAIRED');

    // Turning off locB breaks ONLY pair B; pair A remains online.
    await modeRoute.fetch(new Request('http://localhost/api/only1gpu/session-mode', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'loc-proj-b', mode: 'off' }),
    }));
    const stateB = await (await stateRoute.fetch(new Request('http://localhost/api/only1gpu/state?sessionId=mon-proj-b'))).json();
    assert.equal(stateB.pair.status, 'pair_broken');
    assert.equal(stateB.pair.reason, 'PAIR_TARGET_OFF');
    const wakeResB = await (await ctrlRoute.fetch(new Request('http://localhost/api/only1gpu/control', {
      method: 'POST',
      body: JSON.stringify({ action: 'wake_local', sessionId: 'mon-proj-b' }),
    }))).json();
    assert.equal(wakeResB.result.ok, false);
    assert.equal(wakeResB.result.reason, 'PAIR_TARGET_OFF');

    const stateAAgain = await (await stateRoute.fetch(new Request('http://localhost/api/only1gpu/state?sessionId=mon-proj-a'))).json();
    assert.equal(stateAAgain.pair.status, 'paired_online');

    // Turning locB back to local restores pair B automatically.
    await modeRoute.fetch(new Request('http://localhost/api/only1gpu/session-mode', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'loc-proj-b', mode: 'local' }),
    }));
    const stateBRestored = await (await stateRoute.fetch(new Request('http://localhost/api/only1gpu/state?sessionId=mon-proj-b'))).json();
    assert.equal(stateBRestored.pair.status, 'paired_online');

    // Model-facing prompt instructs about 1-to-1 pairing & model choice.
    const promptSection = ctx._promptSections.get('only1gpu:mode');
    assert.match(promptSection.text({ agent: monA }), /1 对 1 配对/);
    assert.match(promptSection.text({ agent: monA }), /云端模型/);
    assert.match(promptSection.text({ agent: locA }), /本地模型/);

    ctx.disposeAll();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('enabling mode on an unpaired session sends one onboarding prompt, and gpu_setup_pair/create-pair creates paired sessions in the same workspace without changing global default model', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'o1g-onboard-'));
  try {
    const followups = [];
    const createdRecords = [];
    const renamedRecords = [];
    const selectedModels = new Map();
    let globalDefaultSaved = 0;

    const makeRichAgent = (id, { cwd = '/mock-workspace/proj-alpha', initialModel = null } = {}) => {
      const a = createFakeAgent(id);
      a.session.header.cwd = cwd;
      a.followup = (msg) => followups.push({ sessionId: id, msg });
      a.model = {
        current: () => initialModel,
        select: (sel) => { selectedModels.set(id, sel); },
      };
      return a;
    };

    const starter = makeRichAgent('starter-sess', {
      cwd: '/mock-workspace/proj-alpha',
      initialModel: { provider: 'cloud-p', model: 'gemini-test' },
    });

    const ctx = createFakeHostCtx({ agents: [starter] });
    const origGet = ctx.get;
    ctx.get = (name) => {
      if (name === 'workspaceRegistry') {
        return {
          resolveBySession: (sid) => (sid === 'starter-sess' ? { id: 'ws-alpha' } : undefined),
        };
      }
      if (name === 'sessionController') {
        return {
          create: async (req) => {
            createdRecords.push(req);
            const newAgent = makeRichAgent(req.sessionId, { cwd: '/mock-workspace/proj-alpha' });
            ctx._addAgent(newAgent);
            return { sessionId: req.sessionId };
          },
          rename: async ({ sessionId, title }) => {
            renamedRecords.push({ sessionId, title });
            return { title, seq: 1 };
          },
          selectModel: async () => {
            globalDefaultSaved++;
            throw new Error('must NOT call sessionController.selectModel (would overwrite global default)');
          },
        };
      }
      if (name === 'agentDefaultModel') {
        return {
          currentSelection: () => ({ provider: 'cloud-p', model: 'gemini-test' }),
        };
      }
      if (name === 'llm') {
        return {
          listProviders: async () => [{ id: 'local-mock' }, { id: 'cloud-p' }],
          listModels: async (providerId) => (
            providerId === 'local-mock'
              ? [{ id: 'mock-local-model', name: 'Mock Local Model' }]
              : [{ id: 'gemini-test', name: 'Gemini Test' }]
          ),
        };
      }
      return origGet(name);
    };

    plugin.apply(ctx, {
      client: makeFakeClient([]),
      sessionModesPath: path.join(tmpDir, 'modes.json'),
      autoStartOnApply: false,
    });

    const modeRoute = ctx._routes.get('/api/only1gpu/session-mode');
    const stateRoute = ctx._routes.get('/api/only1gpu/state');
    const createPairRoute = ctx._routes.get('/api/only1gpu/create-pair');

    // 1. Turning on monitor on unpaired starter session triggers exactly one onboarding followup.
    const enableRes = await (await modeRoute.fetch(new Request('http://localhost/api/only1gpu/session-mode', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'starter-sess', mode: 'monitor' }),
    }))).json();
    assert.equal(enableRes.greetingTriggered, true);
    assert.equal(followups.length, 1);
    assert.equal(followups[0].sessionId, 'starter-sess');
    assert.equal(followups[0].msg.source.summary, 'pair_onboarding');
    assert.match(followups[0].msg.content[0].text, /云端监控/);
    assert.match(followups[0].msg.content[0].text, /本地执行/);

    // Toggling off and back on does not spam duplicate onboarding followups.
    await modeRoute.fetch(new Request('http://localhost/api/only1gpu/session-mode', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'starter-sess', mode: 'off' }),
    }));
    const reEnableRes = await (await modeRoute.fetch(new Request('http://localhost/api/only1gpu/session-mode', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'starter-sess', mode: 'monitor' }),
    }))).json();
    assert.equal(reEnableRes.greetingTriggered, false);
    assert.equal(followups.length, 1);

    // 2. gpu_setup_pair requires explicit confirm: true.
    const setupTool = starter._ownTools.get('gpu_setup_pair');
    assert.ok(setupTool);
    const refused = await setupTool.execute({ confirm: false });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'CONFIRMATION_REQUIRED');
    assert.equal(createdRecords.length, 0);

    // 3. Confirmed gpu_setup_pair creates two sessions in ws-alpha, pairs them, pins session-local models,
    //    never mutates global default model, never triggers onboarding greetings on new pair, and redacts IDs.
    const modelCreated = await setupTool.execute({ confirm: true });
    assert.equal(modelCreated.ok, true);
    assert.equal(modelCreated.localCreated, true);
    assert.equal(modelCreated.monitorCreated, true);
    assert.equal(modelCreated.paired, true);
    assert.equal('localSessionId' in modelCreated, false);
    assert.equal('monitorSessionId' in modelCreated, false);
    assert.equal(createdRecords.length, 2);
    assert.equal(createdRecords[0].workspaceId, 'ws-alpha');
    assert.equal(createdRecords[1].workspaceId, 'ws-alpha');
    assert.equal(globalDefaultSaved, 0);
    assert.equal(followups.length, 1);

    const locId = createdRecords[0].sessionId;
    const monId = createdRecords[1].sessionId;
    assert.deepEqual(selectedModels.get(locId), { provider: 'local-mock', model: 'mock-local-model' });
    assert.deepEqual(selectedModels.get(monId), { provider: 'cloud-p', model: 'gemini-test' });
    assert.deepEqual(
      renamedRecords.map((r) => r.title),
      ['单卡本地执行', '单卡云端监控'],
    );

    const locState = await (await stateRoute.fetch(new Request(`http://localhost/api/only1gpu/state?sessionId=${locId}`))).json();
    assert.equal(locState.session.mode, 'local');
    assert.equal(locState.pair.status, 'paired_online');
    assert.equal(locState.pair.partnerSessionId, monId);
    assert.equal(locState.canCreatePair, true);
    assert.equal(locState.modelChoices.local.length, 1);
    assert.equal(locState.modelChoices.cloud.length, 1);

    // 4. UI route POST /api/only1gpu/create-pair returns full IDs for human use.
    const uiRes = await createPairRoute.fetch(new Request('http://localhost/api/only1gpu/create-pair', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: 'starter-sess',
        localTitle: '项目A本地',
        monitorTitle: '项目A监控',
      }),
    }));
    assert.equal(uiRes.status, 200);
    const uiBody = await uiRes.json();
    assert.equal(uiBody.ok, true);
    assert.equal(uiBody.workspaceId, 'ws-alpha');
    assert.ok(uiBody.localSessionId);
    assert.ok(uiBody.monitorSessionId);
    assert.equal(uiBody.pair.status, 'paired_online');

    ctx.disposeAll();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('gpu_control and /api/only1gpu/control redact error messages with known error codes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'o1g-ctrl-redact-'));
  try {
    const leak = 'http://127.0.0.1:9999/secret/local/path';
    const failingClient = {
      ...makeFakeClient([]),
      pause: async () => {
        const err = new Error(`Only1GPU broker unreachable at ${leak}`);
        err.code = 'BROKER_UNREACHABLE';
        throw err;
      },
    };
    const mon = createFakeAgent('mon-redact');
    const ctx = createFakeHostCtx({ agents: [mon] });
    plugin.apply(ctx, {
      client: failingClient,
      sessionModesPath: path.join(tmpDir, 'modes.json'),
      autoStartOnApply: false,
    });

    await ctx._routes.get('/api/only1gpu/session-mode').fetch(
      new Request('http://localhost/api/only1gpu/session-mode', {
        method: 'POST',
        body: JSON.stringify({ sessionId: 'mon-redact', mode: 'monitor', skipGreeting: true }),
      }),
    );

    const toolRes = await mon._ownTools.get('gpu_control').execute({ action: 'pause' });
    assert.equal(toolRes.ok, false);
    assert.equal(toolRes.code, 'BROKER_UNREACHABLE');
    assert.equal(toolRes.error, 'Control request failed: BROKER_UNREACHABLE');
    assert.equal(JSON.stringify(toolRes).includes(leak), false);

    const routeRes = await ctx._routes.get('/api/only1gpu/control').fetch(
      new Request('http://localhost/api/only1gpu/control', {
        method: 'POST',
        body: JSON.stringify({ action: 'pause', sessionId: 'mon-redact' }),
      }),
    );
    assert.equal(routeRes.status, 500);
    const routeBody = await routeRes.json();
    assert.equal(routeBody.code, 'BROKER_UNREACHABLE');
    assert.equal(routeBody.error, 'Control request failed: BROKER_UNREACHABLE');
    assert.equal(JSON.stringify(routeBody).includes(leak), false);

    ctx.disposeAll();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
