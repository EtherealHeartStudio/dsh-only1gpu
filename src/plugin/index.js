import crypto from 'node:crypto';
import path from 'node:path';
import { sanitizeErrorCode } from '../shared/errors.js';
import { BrokerClient } from './client.js';
import { runDoctor } from './doctor.js';
import {
  defaultSessionModesPath,
  normalizeSessionMode,
  SessionModeStore,
} from './session-modes.js';
import {
  BrokerSupervisor,
  normalizePluginSettings,
  validateBrokerSettings,
} from './supervisor.js';

const ANY_OBJECT_OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value ?? null, null, 2) }],
};

const API_PATHS = Object.freeze({
  state: '/api/only1gpu/state',
  sessionMode: '/api/only1gpu/session-mode',
  sessionPair: '/api/only1gpu/session-pair',
  createPair: '/api/only1gpu/create-pair',
  control: '/api/only1gpu/control',
  doctor: '/api/only1gpu/doctor',
  config: '/api/only1gpu/config',
  broker: '/api/only1gpu/broker',
});

const OPAQUE_ID_RE = /^[a-z0-9_-]{4,64}$/i;
const LOCAL_MODEL_RE = /(local[-_]|strata|ollama|lmstudio|llamacpp|vllm|127\.0\.0\.1|localhost)/i;

const WAKE_LOCAL_TEXT = 'Only1GPU 系统提醒：Broker 已恢复或配对监控端请求对账，请调用 gpu_batch_status 检查当前批次状态并继续。';

function classifyModelRoute(provider, model) {
  const p = String(provider ?? '');
  const m = String(model ?? '');
  if (!p && !m) return 'unknown';
  return LOCAL_MODEL_RE.test(`${p}/${m}`) ? 'local' : 'cloud';
}

function buildOnboardingText(mode) {
  const modeLabel = mode === 'monitor' ? '云端监控' : '本地执行';
  return [
    `Only1GPU 系统提醒：当前会话已开启「${modeLabel}」模式，但尚未与另一半会话完成 1 对 1 配对。`,
    '请用简洁友好的中文直接询问用户：是否需要帮忙在当前同一项目中新建两个会话（一个「云端监控」会话、一个「本地执行」会话），并自动将它们 1 对 1 配对？',
    '并简短说明：确认后将调用 gpu_setup_pair 创建空白会话并自动配对，不会读取或修改任何现有对话与全局默认模型。',
    '本次只需提出询问，不要提前调用任何创建或控制工具。',
  ].join('\n');
}

const MONITOR_PROMPT_SECTION = [
  'Only1GPU 云端监控模式已开启。',
  '本会话与一个本地执行会话 1 对 1 配对。你仅能调用 gpu_status、gpu_events、gpu_control（pause/resume/retry/restart/wake_local）、gpu_setup_pair。',
  'gpu_status 的 pair 字段显示当前配对状态（unpaired / paired_online / paired_offline / pair_broken）及原因码，peers 字段仅含全局在线会话计数，不包含任何会话 ID、标题或内容。',
  '若配对未成功，可询问用户是否需要调用 gpu_setup_pair 在同一项目中新建一对「云端监控 + 本地执行」会话并自动配对，或由用户在 UI 面板中通过会话 ID 手动配对。',
  '如需提醒配对的本地执行会话对账恢复，请调用 gpu_control({ action: "wake_local" })（可选传不透明 batchId）；该动作仅唤醒当前配对的本地会话并发送固定短句，不允许自由文本。',
  '你无法读写文件、执行命令或访问本地会话、提示词、工作流与产物；请勿要求用户粘贴创作内容。',
  '本模式应运行在云端模型上；若当前为本地模型，单卡跑批停机期间本会话将无法响应。',
  '用简洁中文汇报状态枚举、显存、任务计数与错误码，并在用户要求或出现明确异常时调用白名单控制动作。',
].join('\n');

const LOCAL_PROMPT_SECTION = [
  'Only1GPU 本地执行模式已开启。',
  '本会话可与一个云端监控会话 1 对 1 配对。gpu_status 的 pair 字段显示配对状态（不含对方会话内容或标题）；peers 字段仅含全局在线计数。若未配对且用户希望协助建对，可调用 gpu_setup_pair({ confirm: true }) 在同一项目新建双会话并配对。',
  '提交生图/视频批次时请调用 gpu_submit_batch（优先传 payloadFile，勿将大 JSON 塞进上下文）；该调用会阻塞等待切换、执行并自动恢复本地 LLM。',
  '你可能会收到来自配对监控端的固定 Only1GPU 系统提醒（wake_local），收到后请调用 gpu_batch_status 对账并继续。',
  '本模式应运行在本地模型上，确保创作内容不出本机。',
  '若报错为 WORKFLOW_INVALID / MISSING_MODEL_OR_NODE / SPEC_FILE_MISSING，请直接修正工作流或路径后重提，不要盲目重试。',
].join('\n');

export function resolvePluginConfig(ctx, localConfig = {}) {
  const hostConfig = ctx?.get?.('only1gpuConfig') ?? {};
  const merged = normalizePluginSettings({
    ...hostConfig,
    ...localConfig,
    brokerUrl: localConfig.brokerUrl ?? hostConfig.brokerUrl ?? process.env.ONLY1GPU_BROKER_URL ?? '',
    tokenFile: localConfig.tokenFile ?? hostConfig.tokenFile ?? process.env.ONLY1GPU_TOKEN_FILE ?? '',
    configPath: localConfig.configPath ?? hostConfig.configPath ?? process.env.ONLY1GPU_CONFIG_PATH ?? '',
  });
  return {
    ...merged,
    profilePath: localConfig.profilePath ?? hostConfig.profilePath ?? null,
    token: localConfig.token ?? hostConfig.token ?? null,
    client: localConfig.client ?? hostConfig.client ?? null,
  };
}

export function createClientFromConfig(config = {}) {
  const url = config.brokerUrl || 'http://127.0.0.1:17890';
  return new BrokerClient({
    url,
    token: config.token ?? null,
    tokenFile: config.tokenFile || null,
    tokenEnv: config.tokenEnv ?? 'ONLY1GPU_TOKEN',
    timeoutMs: config.timeoutMs ?? 600000,
  });
}

function redactPairForModel(pair) {
  return {
    status: pair.status,
    paired: pair.paired,
    partnerOnline: pair.partnerOnline,
    partnerMode: pair.partnerMode,
    reason: pair.reason,
  };
}

export function buildStatusTool(getActiveClient, getPeerCounts = null, getPairStatus = null) {
  return {
    name: 'gpu_status',
    description: 'Return the strictly redacted status snapshot of the local Only1GPU broker (state, VRAM, resident/worker readiness, active batch counters, 1-to-1 pair status, and online peer session counts).',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: ANY_OBJECT_OUTPUT,
    execute: async () => {
      const status = await getActiveClient().getStatus();
      const peers = typeof getPeerCounts === 'function'
        ? getPeerCounts()
        : { localSessions: 0, monitorSessions: 0 };
      const pair = typeof getPairStatus === 'function'
        ? redactPairForModel(getPairStatus())
        : null;
      return { ...status, peers, ...(pair ? { pair } : {}) };
    },
  };
}

export function buildEventsTool(getActiveClient) {
  return {
    name: 'gpu_events',
    description: 'Return strictly redacted recent events from the local Only1GPU broker (event code, state, opaque IDs, numeric/boolean telemetry only; no prompts, paths, or local messages).',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Maximum number of events to return (default 30).' },
      },
      additionalProperties: false,
    },
    output: ANY_OBJECT_OUTPUT,
    execute: async (args) => getActiveClient().getEvents(args?.limit ?? 30),
  };
}

export function buildControlTool(getActiveClient, wakeLocalSessions = null) {
  return {
    name: 'gpu_control',
    description: 'Run an allow-listed control action on the local Only1GPU broker: pause, resume, retry (by opaque jobId), restart (resident or worker), or wake_local (sends a fixed reconciliation reminder only to the paired online local execution session; no free text allowed). Never reads files, prompts, or local session data.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['pause', 'resume', 'retry', 'restart', 'wake_local'],
          description: 'Allow-listed broker action.',
        },
        batchId: { type: 'string', description: 'Optional opaque batch ID for pause, resume, or wake_local.' },
        jobId: { type: 'string', description: 'Opaque job ID required when action is retry.' },
        service: { type: 'string', enum: ['resident', 'worker'], description: 'Target service when action is restart.' },
        worker: { type: 'string', description: 'Optional worker name when restarting a worker.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: ANY_OBJECT_OUTPUT,
    execute: async (args) => {
      const client = getActiveClient();
      try {
        switch (args?.action) {
          case 'pause':
            return await client.pause(args.batchId);
          case 'resume':
            return await client.resume(args.batchId);
          case 'retry':
            if (!args.jobId) throw new Error('jobId is required when action is "retry"');
            return await client.retryJob(args.jobId);
          case 'restart':
            if (args.service !== 'resident' && args.service !== 'worker') {
              throw new Error('service must be "resident" or "worker" when action is "restart"');
            }
            return await client.restartService(args.service, args.worker);
          case 'wake_local':
            if (typeof wakeLocalSessions !== 'function') {
              return { ok: false, woken: 0, reason: 'WAKE_UNAVAILABLE' };
            }
            return wakeLocalSessions({ batchId: args.batchId });
          default:
            throw new Error(`Unsupported control action: ${String(args?.action)}`);
        }
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err
          ? sanitizeErrorCode(err.code)
          : null;
        if (code) {
          return { ok: false, code, error: `Control request failed: ${code}` };
        }
        throw err;
      }
    },
  };
}

export function buildSetupPairTool(createPairForModel = null) {
  return {
    name: 'gpu_setup_pair',
    description: 'After explicit user confirmation, create two new blank sessions in the same project/workspace (one Cloud Monitor and one Local Exec), assign suitable session-local models without changing the global default model, and pair them 1-to-1. Never reads files or existing session history.',
    parameters: {
      type: 'object',
      properties: {
        confirm: {
          type: 'boolean',
          description: 'Must be true after the user confirms creating and pairing the two sessions.',
        },
        localTitle: { type: 'string', description: 'Optional display title for the local execution session.' },
        monitorTitle: { type: 'string', description: 'Optional display title for the cloud monitor session.' },
      },
      required: ['confirm'],
      additionalProperties: false,
    },
    output: ANY_OBJECT_OUTPUT,
    execute: async (args) => {
      if (args?.confirm !== true) {
        return {
          ok: false,
          reason: 'CONFIRMATION_REQUIRED',
          message: '请先确认用户同意创建双会话，再传 confirm: true 调用。',
        };
      }
      if (typeof createPairForModel !== 'function') {
        return {
          ok: false,
          reason: 'SESSION_CREATE_UNAVAILABLE',
          message: '当前宿主未提供会话创建能力，请在 UI 中手动新建两个会话并配对。',
        };
      }
      return createPairForModel({
        localTitle: args.localTitle,
        monitorTitle: args.monitorTitle,
      });
    },
  };
}

export function buildLocalTools(getActiveClient, getResolvedConfig, getPeerCounts = null, getPairStatus = null, createPairForModel = null) {
  return [
    buildStatusTool(getActiveClient, getPeerCounts, getPairStatus),
    buildSetupPairTool(createPairForModel),
    {
      name: 'gpu_submit_batch',
      description: 'Submit a batch of GPU jobs to the local Only1GPU broker. Blocks until the batch completes, fails, pauses, or is cancelled and the resident LLM is restored. Pass native API JSON (`payload`) or a local JSON path (`payloadFile`).',
      parameters: {
        type: 'object',
        properties: {
          worker: {
            type: 'string',
            description: 'Optional configured worker name; defaults to broker defaultWorker.',
          },
          jobs: {
            type: 'array',
            description: 'Ordered list of jobs to execute sequentially under the exclusive GPU lease.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Optional local client job ID (kept strictly local).' },
                payload: { type: 'object', description: 'Native worker API JSON payload (ComfyUI API prompt format, never UI format).' },
                payloadFile: { type: 'string', description: 'Path to a local JSON file containing the native worker API payload.' },
                timeoutMs: { type: 'integer', description: 'Optional per-job timeout in milliseconds.' },
                maxAttempts: { type: 'integer', description: 'Optional max retry attempts for retryable errors.' },
              },
              additionalProperties: false,
            },
          },
          timeoutMs: {
            type: 'integer',
            description: 'Optional default job timeout in milliseconds.',
          },
        },
        required: ['jobs'],
        additionalProperties: false,
      },
      output: ANY_OBJECT_OUTPUT,
      timeoutMs: getResolvedConfig().submitTimeoutMs,
      execute: async (args) => {
        const submitTimeoutMs = getResolvedConfig().submitTimeoutMs;
        return getActiveClient().submitBatch(args, { wait: true, timeoutMs: submitTimeoutMs });
      },
    },
    {
      name: 'gpu_batch_status',
      description: 'Read local batch status, job outcomes, outputs, and error codes by opaque batch ID.',
      parameters: {
        type: 'object',
        properties: {
          batchId: { type: 'string', description: 'Opaque batch ID returned by gpu_submit_batch.' },
        },
        required: ['batchId'],
        additionalProperties: false,
      },
      output: ANY_OBJECT_OUTPUT,
      execute: async (args) => getActiveClient().getBatch(args.batchId),
    },
    {
      name: 'gpu_batch_cancel',
      description: 'Cancel a batch locally, interrupt the active worker job, and restore the resident LLM.',
      parameters: {
        type: 'object',
        properties: {
          batchId: { type: 'string', description: 'Opaque batch ID to cancel.' },
        },
        required: ['batchId'],
        additionalProperties: false,
      },
      output: ANY_OBJECT_OUTPUT,
      execute: async (args) => getActiveClient().cancelBatch(args.batchId),
    },
  ];
}

export function buildMonitorTools(getActiveClient, getPeerCounts = null, wakeLocalSessions = null, getPairStatus = null, createPairForModel = null) {
  return [
    buildStatusTool(getActiveClient, getPeerCounts, getPairStatus),
    buildEventsTool(getActiveClient),
    buildControlTool(getActiveClient, wakeLocalSessions),
    buildSetupPairTool(createPairForModel),
  ];
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

async function readJsonRequest(request) {
  const text = await request.text();
  if (!text) return {};
  return JSON.parse(text);
}

function getAgentSessionId(agent) {
  return agent?.session?.id ?? null;
}

function isSubagent(agent) {
  return agent?.session?.header?.origin === 'subagent';
}

function lookupService(ctx, serviceName) {
  if (!ctx) return undefined;
  if (typeof ctx.get === 'function') return ctx.get(serviceName);
  return ctx[serviceName];
}

function safeCallDisposer(fn) {
  if (typeof fn !== 'function') return;
  try {
    fn();
  } catch {
    // Ignore double-dispose during shutdown.
  }
}

function createAgentScopeManager({ ctx, modeStore, getClient, getConfig }) {
  /** @type {Map<object, Array<() => void>>} */
  const activeDisposers = new Map();
  /** @type {Set<string>} */
  const greetedSessions = new Set();

  const clearAgent = (agent) => {
    const list = activeDisposers.get(agent);
    if (!list) return;
    activeDisposers.delete(agent);
    for (const d of list.reverse()) safeCallDisposer(d);
  };

  const getPeerCounts = () => {
    const agents = lookupService(ctx, 'agents');
    let localSessions = 0;
    let monitorSessions = 0;
    if (agents && typeof agents.list === 'function') {
      for (const agent of agents.list()) {
        if (!agent || isSubagent(agent)) continue;
        const mode = modeStore.get(getAgentSessionId(agent));
        if (mode === 'local') localSessions++;
        else if (mode === 'monitor') monitorSessions++;
      }
    }
    return { localSessions, monitorSessions };
  };

  const getLiveAgent = (sessionId) => {
    if (!sessionId) return null;
    const agents = lookupService(ctx, 'agents');
    const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : null;
    if (!agent || isSubagent(agent)) return null;
    return agent;
  };

  const discoverModelChoices = async () => {
    const llm = lookupService(ctx, 'llm');
    const local = [];
    const cloud = [];
    if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
      return { local, cloud };
    }
    let providers = [];
    try {
      providers = await llm.listProviders();
    } catch {
      return { local, cloud };
    }
    for (const provider of providers ?? []) {
      const providerId = typeof provider?.id === 'string' ? provider.id : '';
      if (!providerId) continue;
      let models = [];
      try {
        models = await llm.listModels(providerId);
      } catch {
        continue;
      }
      for (const m of models ?? []) {
        const modelId = typeof m?.id === 'string' ? m.id : '';
        if (!modelId) continue;
        const item = {
          provider: providerId,
          model: modelId,
          name: typeof m?.name === 'string' && m.name ? m.name : modelId,
        };
        if (classifyModelRoute(providerId, modelId) === 'local') local.push(item);
        else cloud.push(item);
      }
    }
    return { local, cloud };
  };

  const readDefaultModel = () => {
    const svc = lookupService(ctx, 'agentDefaultModel');
    if (!svc || typeof svc.currentSelection !== 'function') return null;
    try {
      const sel = svc.currentSelection();
      if (sel?.provider && sel?.model) {
        return { provider: sel.provider, model: sel.model };
      }
    } catch {
      return null;
    }
    return null;
  };

  const createPairInSameProject = async ({
    sourceSessionId,
    localModel = null,
    monitorModel = null,
    localTitle = '单卡本地执行',
    monitorTitle = '单卡云端监控',
    skipIfPaired = false,
  } = {}) => {
    if (skipIfPaired && sourceSessionId) {
      const existingPair = getPairStatus(sourceSessionId);
      if (existingPair.paired) {
        return {
          ok: true,
          alreadyPaired: true,
          localCreated: false,
          monitorCreated: false,
          paired: true,
          message: '当前会话已完成配对，无需重复创建。',
        };
      }
    }

    const sessionController = lookupService(ctx, 'sessionController');
    if (!sessionController || typeof sessionController.create !== 'function') {
      return {
        ok: false,
        code: 'SESSION_CREATE_UNAVAILABLE',
        error: '当前宿主未提供 sessionController.create 服务，请手动新建两个会话后通过 ID 配对。',
      };
    }

    const workspaceRegistry = lookupService(ctx, 'workspaceRegistry');
    const sourceAgent = getLiveAgent(sourceSessionId);
    const workspace = (sourceSessionId && workspaceRegistry && typeof workspaceRegistry.resolveBySession === 'function')
      ? workspaceRegistry.resolveBySession(sourceSessionId)
      : null;
    const fallbackCwd = sourceAgent?.session?.header?.cwd ?? null;

    if (!workspace && !fallbackCwd) {
      return {
        ok: false,
        code: 'WORKSPACE_NOT_FOUND',
        error: '无法确定当前会话所属项目或工作目录，请先在项目内打开会话再重试。',
      };
    }

    const choices = await discoverModelChoices();
    const sourceSel = sourceAgent?.model?.current?.() ?? null;
    const defaultSel = readDefaultModel();

    const pickModel = (explicit, desiredKind) => {
      if (explicit && typeof explicit.provider === 'string' && explicit.provider && typeof explicit.model === 'string' && explicit.model) {
        return { provider: explicit.provider, model: explicit.model };
      }
      if (desiredKind === 'cloud') {
        if (sourceSel && classifyModelRoute(sourceSel.provider, sourceSel.model) === 'cloud') {
          return { provider: sourceSel.provider, model: sourceSel.model };
        }
        if (defaultSel && classifyModelRoute(defaultSel.provider, defaultSel.model) === 'cloud') {
          return { provider: defaultSel.provider, model: defaultSel.model };
        }
        if (choices.cloud.length > 0) {
          return { provider: choices.cloud[0].provider, model: choices.cloud[0].model };
        }
        return null;
      }
      if (sourceSel && classifyModelRoute(sourceSel.provider, sourceSel.model) === 'local') {
        return { provider: sourceSel.provider, model: sourceSel.model };
      }
      if (defaultSel && classifyModelRoute(defaultSel.provider, defaultSel.model) === 'local') {
        return { provider: defaultSel.provider, model: defaultSel.model };
      }
      if (choices.local.length > 0) {
        return { provider: choices.local[0].provider, model: choices.local[0].model };
      }
      return null;
    };

    const resolvedLocalModel = pickModel(localModel, 'local');
    const resolvedMonitorModel = pickModel(monitorModel, 'cloud');
    const cleanLocalTitle = typeof localTitle === 'string' && localTitle.trim() ? localTitle.trim().slice(0, 80) : '单卡本地执行';
    const cleanMonitorTitle = typeof monitorTitle === 'string' && monitorTitle.trim() ? monitorTitle.trim().slice(0, 80) : '单卡云端监控';

    const createReqBase = workspace?.id !== undefined
      ? { workspaceId: workspace.id }
      : { cwd: fallbackCwd };

    const localSessionId = crypto.randomUUID();
    const monitorSessionId = crypto.randomUUID();
    greetedSessions.add(localSessionId);
    greetedSessions.add(monitorSessionId);

    const localCreated = await sessionController.create({ ...createReqBase, sessionId: localSessionId });
    const monitorCreated = await sessionController.create({ ...createReqBase, sessionId: monitorSessionId });
    const actualLocalId = localCreated?.sessionId ?? localSessionId;
    const actualMonitorId = monitorCreated?.sessionId ?? monitorSessionId;
    greetedSessions.add(actualLocalId);
    greetedSessions.add(actualMonitorId);

    setSessionMode(actualLocalId, 'local', { skipGreeting: true });
    setSessionMode(actualMonitorId, 'monitor', { skipGreeting: true });

    const pairRes = modeStore.pair(actualMonitorId, actualLocalId);
    if (!pairRes.ok) {
      return {
        ok: false,
        code: pairRes.code,
        error: pairRes.error,
      };
    }

    // Pin session-local models directly via agent.model.select (never mutates global default model).
    const applyLocalModel = (sid, sel) => {
      if (!sel) return false;
      const agent = getLiveAgent(sid);
      if (agent?.model && typeof agent.model.select === 'function') {
        try {
          agent.model.select(sel);
          return true;
        } catch {
          return false;
        }
      }
      return false;
    };
    const localModelApplied = applyLocalModel(actualLocalId, resolvedLocalModel);
    const monitorModelApplied = applyLocalModel(actualMonitorId, resolvedMonitorModel);

    if (typeof sessionController.rename === 'function') {
      try { await sessionController.rename({ sessionId: actualLocalId, title: cleanLocalTitle }); } catch { /* optional */ }
      try { await sessionController.rename({ sessionId: actualMonitorId, title: cleanMonitorTitle }); } catch { /* optional */ }
    }

    return {
      ok: true,
      workspaceId: workspace?.id ?? null,
      localSessionId: actualLocalId,
      monitorSessionId: actualMonitorId,
      localTitle: cleanLocalTitle,
      monitorTitle: cleanMonitorTitle,
      localModel: localModelApplied ? resolvedLocalModel : null,
      monitorModel: monitorModelApplied ? resolvedMonitorModel : null,
      pair: getPairStatus(actualMonitorId),
      peers: getPeerCounts(),
    };
  };

  const maybeSendOnboardingGreeting = (sessionId, mode) => {
    if (mode !== 'monitor' && mode !== 'local') return false;
    if (greetedSessions.has(sessionId)) return false;
    const pair = getPairStatus(sessionId);
    if (pair.paired) return false;
    const liveAgent = getLiveAgent(sessionId);
    if (!liveAgent || typeof liveAgent.followup !== 'function') return false;
    greetedSessions.add(sessionId);
    try {
      liveAgent.followup(Object.freeze({
        id: crypto.randomUUID(),
        role: 'user',
        content: Object.freeze([Object.freeze({ type: 'text', text: buildOnboardingText(mode) })]),
        source: Object.freeze({ kind: 'only1gpu', form: 'notice', summary: 'pair_onboarding' }),
      }));
      return true;
    } catch {
      greetedSessions.delete(sessionId);
      return false;
    }
  };

  const getPairStatus = (sessionId) => {
    if (!sessionId) {
      return {
        status: 'off',
        paired: false,
        partnerSessionId: null,
        partnerOnline: false,
        partnerMode: null,
        reason: null,
        message: null,
      };
    }
    const selfEntry = modeStore.getEntry(sessionId);
    const partnerId = selfEntry.pairId;
    if (selfEntry.mode === 'off') {
      return {
        status: 'off',
        paired: false,
        partnerSessionId: partnerId,
        partnerOnline: false,
        partnerMode: partnerId ? modeStore.get(partnerId) : null,
        reason: partnerId ? 'SELF_OFF' : null,
        message: partnerId ? '当前会话已关闭单卡模式，与对方会话的配对暂未生效。' : null,
      };
    }
    if (!partnerId) {
      return {
        status: 'unpaired',
        paired: false,
        partnerSessionId: null,
        partnerOnline: false,
        partnerMode: null,
        reason: 'UNPAIRED',
        message: '尚未配对对方会话。请在面板复制本会话 ID，并在另一个会话中输入对方 ID 完成 1 对 1 配对。',
      };
    }

    const partnerEntry = modeStore.getEntry(partnerId);
    const livePartner = getLiveAgent(partnerId);
    if (partnerEntry.mode === 'off') {
      return {
        status: 'pair_broken',
        paired: false,
        partnerSessionId: partnerId,
        partnerOnline: Boolean(livePartner),
        partnerMode: 'off',
        reason: 'PAIR_TARGET_OFF',
        message: '配对失败：对方会话未开启单卡模式或已关闭，请在对方会话重新开启对应模式或解除配对。',
      };
    }
    if (partnerEntry.mode === selfEntry.mode) {
      return {
        status: 'pair_broken',
        paired: false,
        partnerSessionId: partnerId,
        partnerOnline: Boolean(livePartner),
        partnerMode: partnerEntry.mode,
        reason: 'PAIR_MODE_CONFLICT',
        message: '配对失败：双方模式相同；必须一个为「云端监控」、一个为「本地执行」。',
      };
    }
    if (partnerEntry.pairId !== sessionId) {
      return {
        status: 'pair_broken',
        paired: false,
        partnerSessionId: partnerId,
        partnerOnline: Boolean(livePartner),
        partnerMode: partnerEntry.mode,
        reason: 'PAIR_ASYMMETRIC',
        message: '配对失败：配对关系不一致（对方未配对回当前会话），请解除后重新配对。',
      };
    }
    if (!livePartner) {
      return {
        status: 'paired_offline',
        paired: true,
        partnerSessionId: partnerId,
        partnerOnline: false,
        partnerMode: partnerEntry.mode,
        reason: 'PAIR_TARGET_OFFLINE',
        message: '配对会话当前离线或未打开，打开对方会话后自动恢复在线。',
      };
    }
    return {
      status: 'paired_online',
      paired: true,
      partnerSessionId: partnerId,
      partnerOnline: true,
      partnerMode: partnerEntry.mode,
      reason: null,
      message: null,
    };
  };

  const pairSessions = (sessionId, partnerSessionId) => {
    const targetId = typeof partnerSessionId === 'string' ? partnerSessionId.trim() : '';
    if (!targetId) {
      return {
        ok: false,
        code: 'PAIR_INVALID_ID',
        error: '请输入对方会话 ID。',
        pair: getPairStatus(sessionId),
      };
    }
    if (targetId === sessionId) {
      return {
        ok: false,
        code: 'PAIR_SELF',
        error: '不能与当前会话自身配对，请填入对方会话 ID。',
        pair: getPairStatus(sessionId),
      };
    }
    const targetEntry = modeStore.getEntry(targetId);
    const targetLive = getLiveAgent(targetId);
    if (!targetLive && targetEntry.mode === 'off') {
      return {
        ok: false,
        code: 'PAIR_TARGET_NOT_FOUND',
        error: '未找到该对方会话，请确认会话 ID 是否正确，并确保对方会话已打开且开启了对应模式。',
        pair: getPairStatus(sessionId),
      };
    }
    const res = modeStore.pair(sessionId, targetId);
    if (!res.ok) {
      return {
        ...res,
        pair: getPairStatus(sessionId),
      };
    }
    return {
      ok: true,
      sessionId,
      partnerSessionId: targetId,
      pair: getPairStatus(sessionId),
      peers: getPeerCounts(),
    };
  };

  const unpairSession = (sessionId) => {
    const res = modeStore.unpair(sessionId);
    if (!res.ok) {
      return { ...res, pair: getPairStatus(sessionId) };
    }
    return {
      ok: true,
      sessionId,
      clearedPartnerId: res.clearedPartnerId,
      pair: getPairStatus(sessionId),
      peers: getPeerCounts(),
    };
  };

  const wakeLocalSessions = ({ fromSessionId = null, batchId } = {}) => {
    const safeBatchId = typeof batchId === 'string' && OPAQUE_ID_RE.test(batchId) ? batchId : null;
    const text = safeBatchId
      ? `Only1GPU 系统提醒：Broker 已恢复或配对监控端请求对账，请调用 gpu_batch_status("${safeBatchId}") 检查状态并继续。`
      : WAKE_LOCAL_TEXT;

    if (!fromSessionId) {
      return { ok: false, woken: 0, reason: 'UNPAIRED', message: '缺少当前监控会话 ID，无法定位配对的本地执行会话。' };
    }
    const selfMode = modeStore.get(fromSessionId);
    if (selfMode !== 'monitor') {
      return { ok: false, woken: 0, reason: 'MONITOR_ONLY', message: '只有「云端监控」会话可以唤醒配对的本地执行会话。' };
    }
    const pair = getPairStatus(fromSessionId);
    if (pair.status !== 'paired_online' || !pair.partnerSessionId) {
      return {
        ok: false,
        woken: 0,
        reason: pair.reason ?? 'UNPAIRED',
        message: pair.message ?? '当前监控会话尚未配对在线的本地执行会话。',
      };
    }
    const targetAgent = getLiveAgent(pair.partnerSessionId);
    if (!targetAgent || typeof targetAgent.followup !== 'function') {
      return {
        ok: false,
        woken: 0,
        reason: 'PAIR_TARGET_OFFLINE',
        message: '配对的本地执行会话当前不可达或离线。',
      };
    }
    targetAgent.followup(Object.freeze({
      id: crypto.randomUUID(),
      role: 'user',
      content: Object.freeze([Object.freeze({ type: 'text', text })]),
      source: Object.freeze({ kind: 'only1gpu', form: 'notice', summary: 'wake_local' }),
    }));
    return {
      ok: true,
      woken: 1,
      ...(safeBatchId ? { batchId: safeBatchId } : {}),
    };
  };

  const applyToAgent = (agent) => {
    if (!agent || isSubagent(agent)) return 'off';
    const sessionId = getAgentSessionId(agent);
    const mode = modeStore.get(sessionId);
    clearAgent(agent);

    if (mode === 'off') return 'off';

    const agentCtx = agent.ctx;
    const tools = lookupService(agentCtx, 'tools');
    if (!tools || typeof tools.register !== 'function') return mode;

    const makeBoundSetup = (sessionId) => async (opts = {}) => {
      const res = await createPairInSameProject({ ...opts, sourceSessionId: sessionId, skipIfPaired: true });
      return {
        ok: res.ok,
        ...(res.alreadyPaired ? { alreadyPaired: true } : {}),
        localCreated: Boolean(res.localSessionId),
        monitorCreated: Boolean(res.monitorSessionId),
        paired: Boolean(res.ok && (res.alreadyPaired || res.pair?.paired)),
        localTitle: res.localTitle ?? null,
        monitorTitle: res.monitorTitle ?? null,
        localModel: res.localModel ?? null,
        monitorModel: res.monitorModel ?? null,
        ...(res.code ? { reason: res.code } : {}),
        message: res.ok
          ? (res.message ?? '已在当前项目创建并配对「单卡本地执行」与「单卡云端监控」两个新会话，请从左侧栏打开使用。')
          : (res.error ?? '创建配对会话失败。'),
      };
    };

    const disposers = [];
    if (mode === 'monitor') {
      // Mask every inherited tool first; own-scope registrations remain visible.
      if (typeof tools.restrict === 'function') {
        disposers.push(tools.restrict({ allow: [] }));
      }
      const boundWake = ({ batchId } = {}) => wakeLocalSessions({ fromSessionId: sessionId, batchId });
      const boundPair = () => getPairStatus(sessionId);
      for (const spec of buildMonitorTools(getClient, getPeerCounts, boundWake, boundPair, makeBoundSetup(sessionId))) {
        disposers.push(tools.register(spec));
      }
    } else if (mode === 'local') {
      const boundPair = () => getPairStatus(sessionId);
      for (const spec of buildLocalTools(getClient, getConfig, getPeerCounts, boundPair, makeBoundSetup(sessionId))) {
        disposers.push(tools.register(spec));
      }
    }

    activeDisposers.set(agent, disposers);
    return mode;
  };

  const reconcileAll = () => {
    const agents = lookupService(ctx, 'agents');
    if (!agents || typeof agents.list !== 'function') return;
    for (const agent of agents.list()) {
      applyToAgent(agent);
    }
  };

  const setSessionMode = (sessionId, rawMode, { skipGreeting = false } = {}) => {
    const prevMode = modeStore.get(sessionId);
    const mode = modeStore.set(sessionId, rawMode);
    const agents = lookupService(ctx, 'agents');
    const liveAgent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : null;
    if (liveAgent) applyToAgent(liveAgent);
    const greetingTriggered = (!skipGreeting && prevMode === 'off' && mode !== 'off')
      ? maybeSendOnboardingGreeting(sessionId, mode)
      : false;
    return {
      sessionId,
      mode,
      live: Boolean(liveAgent),
      greetingTriggered,
      peers: getPeerCounts(),
      pair: getPairStatus(sessionId),
    };
  };

  const disposeAll = () => {
    for (const agent of [...activeDisposers.keys()]) {
      clearAgent(agent);
    }
  };

  return {
    applyToAgent,
    reconcileAll,
    setSessionMode,
    getPeerCounts,
    getPairStatus,
    pairSessions,
    unpairSession,
    createPairInSameProject,
    discoverModelChoices,
    wakeLocalSessions,
    disposeAll,
  };
}

function buildRoutes({ ctx, supervisor, modeStore, scopeManager, getClient, getConfig }) {
  const readDefaultModel = () => {
    const svc = lookupService(ctx, 'agentDefaultModel');
    if (!svc || typeof svc.currentSelection !== 'function') return null;
    try {
      const sel = svc.currentSelection();
      if (sel?.provider && sel?.model) {
        return { provider: sel.provider, model: sel.model };
      }
    } catch {
      return null;
    }
    return null;
  };

  const buildStatePayload = async (sessionId) => {
    const broker = await supervisor.inspect();
    let events = [];
    if (broker.reachable) {
      try {
        const res = await getClient().getEvents(20);
        events = Array.isArray(res?.events) ? res.events : [];
      } catch {
        events = [];
      }
    }
    const mode = sessionId ? modeStore.get(sessionId) : 'off';
    return {
      session: {
        sessionId: sessionId || null,
        mode,
        supported: true,
      },
      pair: scopeManager.getPairStatus(sessionId),
      peers: scopeManager.getPeerCounts(),
      defaultModel: readDefaultModel(),
      canCreatePair: Boolean(lookupService(ctx, 'sessionController')?.create),
      modelChoices: await scopeManager.discoverModelChoices(),
      config: supervisor.getConfigSummary(),
      broker,
      events,
    };
  };

  return [
    {
      path: API_PATHS.state,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const url = new URL(request.url);
          const sessionId = url.searchParams.get('sessionId') ?? '';
          return jsonResponse(await buildStatePayload(sessionId));
        } catch (err) {
          return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
        }
      },
    },
    {
      path: API_PATHS.sessionMode,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await readJsonRequest(request);
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
          if (!sessionId) return jsonResponse({ error: 'sessionId is required' }, 400);
          const mode = normalizeSessionMode(body.mode);
          if (mode !== body.mode) {
            return jsonResponse({ error: 'mode must be one of: off, monitor, local' }, 400);
          }
          const result = scopeManager.setSessionMode(sessionId, mode, {
            skipGreeting: body.skipGreeting === true,
          });
          return jsonResponse({ ok: true, ...result });
        } catch (err) {
          return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      },
    },
    {
      path: API_PATHS.sessionPair,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await readJsonRequest(request);
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
          if (!sessionId) return jsonResponse({ ok: false, error: 'sessionId is required' }, 400);
          const action = String(body.action ?? 'pair');
          if (action === 'unpair') {
            return jsonResponse(scopeManager.unpairSession(sessionId));
          }
          if (action === 'pair') {
            const res = scopeManager.pairSessions(sessionId, body.partnerSessionId);
            return jsonResponse(res, res.ok ? 200 : 409);
          }
          return jsonResponse({ ok: false, error: `Unsupported pair action: ${action}` }, 400);
        } catch (err) {
          return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
        }
      },
    },
    {
      path: API_PATHS.createPair,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await readJsonRequest(request);
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
          if (!sessionId) return jsonResponse({ ok: false, error: 'sessionId is required' }, 400);
          const res = await scopeManager.createPairInSameProject({
            sourceSessionId: sessionId,
            localModel: body.localModel ?? null,
            monitorModel: body.monitorModel ?? null,
            localTitle: body.localTitle,
            monitorTitle: body.monitorTitle,
            skipIfPaired: false,
          });
          return jsonResponse(res, res.ok ? 200 : 409);
        } catch (err) {
          return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
        }
      },
    },
    {
      path: API_PATHS.control,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await readJsonRequest(request);
          const client = getClient();
          const action = String(body.action ?? '');
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
          const mode = sessionId ? modeStore.get(sessionId) : 'off';

          let result;
          switch (action) {
            case 'pause':
              result = await client.pause(body.batchId);
              break;
            case 'resume':
              result = await client.resume(body.batchId);
              break;
            case 'retry':
              if (!body.jobId) return jsonResponse({ error: 'jobId is required' }, 400);
              result = await client.retryJob(body.jobId);
              break;
            case 'restart':
              if (body.service !== 'resident' && body.service !== 'worker') {
                return jsonResponse({ error: 'service must be resident or worker' }, 400);
              }
              result = await client.restartService(body.service, body.worker);
              break;
            case 'cancel':
              if (mode === 'monitor' && body.confirmCancel !== true) {
                return jsonResponse({ error: 'Hard cancel is disabled in monitor mode.' }, 403);
              }
              if (!body.batchId) return jsonResponse({ error: 'batchId is required' }, 400);
              result = await client.cancelBatch(body.batchId);
              break;
            case 'wake_local':
              result = scopeManager.wakeLocalSessions({ fromSessionId: sessionId, batchId: body.batchId });
              break;
            default:
              return jsonResponse({ error: `Unsupported control action: ${action}` }, 400);
          }
          return jsonResponse({ ok: true, result });
        } catch (err) {
          const code = sanitizeErrorCode(err && typeof err === 'object' && 'code' in err ? err.code : null)
            ?? 'INTERNAL_ERROR';
          return jsonResponse({
            ok: false,
            code,
            error: `Control request failed: ${code}`,
          }, 500);
        }
      },
    },
    {
      path: API_PATHS.doctor,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          const cfg = getConfig();
          const conn = supervisor.getResolvedConnection();
          const report = await runDoctor({
            configPath: cfg.configPath || undefined,
            profilePath: cfg.profilePath || undefined,
            brokerUrl: conn.url,
            tokenFile: conn.tokenFile || undefined,
            client: getClient(),
          });
          return jsonResponse(report);
        } catch (err) {
          return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
        }
      },
    },
    {
      path: API_PATHS.broker,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await readJsonRequest(request);
          const action = String(body.action ?? '');
          const force = body.force === true;
          let result;
          if (action === 'start') result = await supervisor.start();
          else if (action === 'stop') result = await supervisor.stop({ force });
          else if (action === 'restart') result = await supervisor.restart({ force });
          else return jsonResponse({ error: `Unsupported broker action: ${action}` }, 400);
          return jsonResponse({ ...result, broker: await supervisor.inspect() });
        } catch (err) {
          return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
        }
      },
    },
    {
      path: API_PATHS.config,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await readJsonRequest(request);
          const nextRaw = {
            configPath: typeof body.configPath === 'string' ? body.configPath.trim() : '',
            autoManageBroker: body.autoManageBroker === true,
            brokerUrl: typeof body.brokerUrl === 'string' ? body.brokerUrl.trim() : '',
            tokenFile: typeof body.tokenFile === 'string' ? body.tokenFile.trim() : '',
            submitTimeoutMs: Number.isInteger(body.submitTimeoutMs) && body.submitTimeoutMs >= 1000
              ? body.submitTimeoutMs
              : 1800000,
          };

          const plan = await supervisor.planConfigChange(nextRaw);
          if (!plan.ok) {
            return jsonResponse({ ok: false, invalidConfig: true, error: plan.error }, 400);
          }

          if (plan.needsStopConfirm && body.confirmStopBroker !== true && body.saveOnly !== true) {
            return jsonResponse({
              ok: false,
              needsStopConfirm: true,
              broker: plan.broker,
              message: plan.broker.busy
                ? `Broker 正在执行任务（状态：${plan.broker.state}），建议等待完成；强制停止将中断当前任务（重启后可自动对账恢复）。`
                : `Broker 当前正在运行（状态：${plan.broker.state}），应用新配置前建议先停止它。`,
            }, 409);
          }

          if (plan.needsStopConfirm && body.confirmStopBroker === true) {
            const stopRes = await supervisor.stop({ force: body.forceStop === true });
            if (!stopRes.ok) {
              return jsonResponse({
                ok: false,
                needsStopConfirm: true,
                busy: stopRes.busy === true,
                external: stopRes.external === true,
                error: stopRes.message,
                broker: await supervisor.inspect(),
              }, 409);
            }
          }

          const entry = ctx.fiber?.entry;
          const editor = ctx.get?.('configEditor');
          const persistedPayload = {
            configPath: nextRaw.configPath,
            autoManageBroker: nextRaw.autoManageBroker,
            brokerUrl: nextRaw.brokerUrl,
            tokenFile: nextRaw.tokenFile,
            submitTimeoutMs: nextRaw.submitTimeoutMs,
          };

          let persisted = false;
          if (entry !== undefined && editor !== undefined && typeof editor.edit === 'function') {
            await editor.edit(entry, (current) => ({ ...(current ?? {}), ...persistedPayload }));
            persisted = true;
          } else {
            supervisor.applySettings(persistedPayload);
          }

          // When running without configEditor (e.g. unit tests) apply broker lifecycle immediately.
          if (!persisted) {
            if (nextRaw.autoManageBroker && nextRaw.configPath && body.saveOnly !== true) {
              await supervisor.ensureAutoStarted();
            } else if ((!nextRaw.configPath || !nextRaw.autoManageBroker) && body.confirmStopBroker === true) {
              await supervisor.stop({ force: body.forceStop === true });
            }
          }

          return jsonResponse({
            ok: true,
            persisted,
            restartPending: Boolean(plan.needsStopConfirm && body.saveOnly === true),
            config: supervisor.getConfigSummary(),
            broker: await supervisor.inspect(),
          });
        } catch (err) {
          return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
        }
      },
    },
  ];
}

export function registerOnly1GpuPlugin(ctx, rawConfig = {}) {
  const settings = normalizePluginSettings(rawConfig);
  const validation = validateBrokerSettings(settings);
  const modesPath = rawConfig.sessionModesPath
    ?? defaultSessionModesPath(validation.loadedConfig?.dataDir ?? null);
  const modeStore = new SessionModeStore(modesPath);

  const supervisor = rawConfig.supervisor ?? new BrokerSupervisor({
    settings,
    serviceStarter: rawConfig.serviceStarter,
    clientFactory: rawConfig.clientFactory,
    logger: ctx?.logger ?? null,
  });

  const getClient = () => rawConfig.client ?? supervisor.createClient();
  const getConfig = () => ({
    ...supervisor.settings,
    profilePath: rawConfig.profilePath ?? null,
  });

  if (typeof ctx.provide === 'function' && typeof ctx.set === 'function') {
    ctx.provide('only1gpuConfig');
    ctx.set('only1gpuConfig', getConfig());
  }

  const scopeManager = createAgentScopeManager({ ctx, modeStore, getClient, getConfig });

  // Register lifecycle cleanup for all per-agent scopes and managed Broker.
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      scopeManager.disposeAll();
      void supervisor.dispose();
    }, 'only1gpu: scopes & broker');
  }

  // Subscribe to agent lifecycle (works even if agents mounts later).
  const attachAgents = (aCtx) => {
    if (typeof aCtx?.on === 'function') {
      const offCreated = aCtx.on('agent/created', ({ agent }) => {
        scopeManager.applyToAgent(agent);
      });
      if (typeof aCtx.effect === 'function' && typeof offCreated === 'function') {
        aCtx.effect(() => offCreated, 'only1gpu: agent/created');
      }
    }
    const agents = lookupService(aCtx, 'agents');
    if (agents && typeof agents.list === 'function') {
      for (const agent of agents.list()) {
        scopeManager.applyToAgent(agent);
      }
    }
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['agents'], attachAgents);
  } else {
    attachAgents(ctx);
  }

  // Optional concise system prompt hint matching the session's active mode.
  const registerPrompt = (pCtx) => {
    const sysPrompt = lookupService(pCtx, 'systemPrompt');
    if (sysPrompt && typeof sysPrompt.section === 'function') {
      const dispose = sysPrompt.section({
        name: 'only1gpu:mode',
        order: 90,
        interpolate: false,
        text: ({ agent }) => {
          if (!agent || isSubagent(agent)) return '';
          const mode = modeStore.get(getAgentSessionId(agent));
          if (mode === 'monitor') return MONITOR_PROMPT_SECTION;
          if (mode === 'local') return LOCAL_PROMPT_SECTION;
          return '';
        },
      });
      if (typeof pCtx.effect === 'function' && typeof dispose === 'function') {
        pCtx.effect(() => dispose, 'only1gpu: system prompt section');
      }
    }
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], registerPrompt);
  } else {
    registerPrompt(ctx);
  }

  // Register authenticated Fetch routes for the Web/Desktop UI.
  const routes = buildRoutes({ ctx, supervisor, modeStore, scopeManager, getClient, getConfig });
  const registerRoutes = (cCtx) => {
    const conn = lookupService(cCtx, 'connection');
    if (conn?.fetch && typeof conn.fetch.register === 'function') {
      for (const route of routes) {
        const dispose = conn.fetch.register(route);
        if (typeof cCtx.effect === 'function' && typeof dispose === 'function') {
          cCtx.effect(() => () => { void dispose(); }, `only1gpu: route ${route.path}`);
        }
      }
    }
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection'], registerRoutes);
  } else {
    registerRoutes(ctx);
  }

  // Automatically start/attach managed Broker if configured and enabled.
  if (rawConfig.autoStartOnApply !== false) {
    void supervisor.ensureAutoStarted().catch(() => undefined);
  }

  return {
    supervisor,
    modeStore,
    scopeManager,
    routes,
    paths: API_PATHS,
  };
}
