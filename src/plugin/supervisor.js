import { startBrokerService } from '../broker/service.js';
import { loadConfig } from '../shared/config.js';
import { ERROR_CODES, Only1GpuError } from '../shared/errors.js';
import { BrokerClient } from './client.js';

const ACTIVE_STATES = new Set([
  'SWITCHING_TO_WORKER',
  'RUNNING_BATCH',
  'SWITCHING_TO_RESIDENT',
  'RECOVERING',
]);

export function normalizePluginSettings(raw = {}) {
  const configPath = typeof raw.configPath === 'string' && raw.configPath.trim().length > 0
    ? raw.configPath.trim()
    : '';
  const brokerUrl = typeof raw.brokerUrl === 'string' && raw.brokerUrl.trim().length > 0
    ? raw.brokerUrl.trim().replace(/\/+$/, '')
    : '';
  const tokenFile = typeof raw.tokenFile === 'string' && raw.tokenFile.trim().length > 0
    ? raw.tokenFile.trim()
    : '';
  const tokenEnv = typeof raw.tokenEnv === 'string' && raw.tokenEnv.trim().length > 0
    ? raw.tokenEnv.trim()
    : 'ONLY1GPU_TOKEN';
  const submitTimeoutMs = Number.isInteger(raw.submitTimeoutMs) && raw.submitTimeoutMs >= 1000
    ? raw.submitTimeoutMs
    : 1800000;
  const timeoutMs = Number.isInteger(raw.timeoutMs) && raw.timeoutMs >= 1000
    ? raw.timeoutMs
    : 600000;
  const autoManageBroker = typeof raw.autoManageBroker === 'boolean'
    ? raw.autoManageBroker
    : Boolean(configPath);
  return {
    configPath,
    brokerUrl,
    tokenFile,
    tokenEnv,
    submitTimeoutMs,
    timeoutMs,
    autoManageBroker,
  };
}

export function validateBrokerSettings(settings) {
  if (!settings.configPath) {
    return { configured: false, valid: true, error: null, loadedConfig: null };
  }
  try {
    const loadedConfig = loadConfig(settings.configPath);
    return { configured: true, valid: true, error: null, loadedConfig };
  } catch (err) {
    return {
      configured: true,
      valid: false,
      error: err instanceof Error ? err.message : String(err),
      loadedConfig: null,
    };
  }
}

export function didBrokerConfigChange(prev, next) {
  return (
    prev.configPath !== next.configPath
    || prev.brokerUrl !== next.brokerUrl
    || prev.tokenFile !== next.tokenFile
    || prev.tokenEnv !== next.tokenEnv
    || prev.autoManageBroker !== next.autoManageBroker
  );
}

/**
 * Manages the optional in-process Broker lifecycle based on plugin settings.
 * - If an external Broker is already listening at brokerUrl, attaches without stopping it.
 * - If configured + autoManageBroker=true and unreachable, starts Broker in-process.
 * - Never leaves orphan processes when the plugin unloads (stops managed Broker cleanly).
 */
export class BrokerSupervisor {
  /**
   * @param {{
   *   settings?: object,
   *   serviceStarter?: typeof startBrokerService,
   *   clientFactory?: (opts: object) => BrokerClient,
   *   logger?: { info?: Function, warn?: Function, error?: Function },
   * }} [options]
   */
  constructor(options = {}) {
    this.settings = normalizePluginSettings(options.settings ?? {});
    this.serviceStarter = options.serviceStarter ?? startBrokerService;
    this.clientFactory = options.clientFactory ?? ((opts) => new BrokerClient(opts));
    this.logger = options.logger ?? null;
    this._managed = null;
    this._starting = null;
    this._stopping = false;
    this._lastError = null;
    this._validation = validateBrokerSettings(this.settings);
  }

  _log(level, message) {
    const fn = this.logger?.[level];
    if (typeof fn === 'function') fn(`[only1gpu] ${message}`);
  }

  getResolvedConnection() {
    const loaded = this._validation.loadedConfig;
    const url = this.settings.brokerUrl
      || (loaded ? `http://${loaded.listen.host}:${loaded.listen.port}` : 'http://127.0.0.1:17890');
    const tokenFile = this.settings.tokenFile
      || loaded?.listen.tokenFile
      || null;
    const tokenEnv = loaded?.listen.tokenEnv ?? this.settings.tokenEnv ?? 'ONLY1GPU_TOKEN';
    return {
      url,
      tokenFile,
      tokenEnv,
      timeoutMs: this.settings.timeoutMs,
      submitTimeoutMs: this.settings.submitTimeoutMs,
    };
  }

  createClient() {
    if (this._managed) {
      return this.clientFactory({
        url: this._managed.url,
        token: this._managed.token,
        tokenFile: this._managed.config.listen.tokenFile,
        tokenEnv: this._managed.config.listen.tokenEnv,
        timeoutMs: this.settings.timeoutMs,
      });
    }
    const conn = this.getResolvedConnection();
    return this.clientFactory(conn);
  }

  isManaged() {
    return this._managed !== null;
  }

  getConfigSummary() {
    const conn = this.getResolvedConnection();
    return {
      configPath: this.settings.configPath,
      autoManageBroker: this.settings.autoManageBroker,
      brokerUrl: this.settings.brokerUrl || conn.url,
      tokenFile: this.settings.tokenFile || conn.tokenFile || '',
      tokenEnv: this.settings.tokenEnv,
      submitTimeoutMs: this.settings.submitTimeoutMs,
      configured: this._validation.configured,
      valid: this._validation.valid,
      error: this._validation.error,
    };
  }

  /**
   * Probe current broker health/state without mutating anything.
   */
  async inspect() {
    const base = {
      configured: this._validation.configured,
      valid: this._validation.valid,
      configError: this._validation.error,
      autoManage: this.settings.autoManageBroker,
      managed: this.isManaged(),
      starting: this._starting !== null,
      stopping: this._stopping,
      lastError: this._lastError,
      url: this._managed ? this._managed.url : this.getResolvedConnection().url,
    };

    if (this._managed) {
      try {
        const status = await this._managed.broker.getPublicStatus();
        return {
          ...base,
          reachable: true,
          running: true,
          busy: ACTIVE_STATES.has(status.state),
          state: status.state,
          status,
        };
      } catch (err) {
        return {
          ...base,
          reachable: false,
          running: false,
          busy: false,
          state: 'ERROR',
          status: null,
          lastError: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // Check if an external Broker is reachable at the configured URL.
    const client = this.createClient();
    try {
      const status = await client.getStatus();
      return {
        ...base,
        reachable: true,
        running: true,
        busy: ACTIVE_STATES.has(status.state),
        state: status.state,
        status,
      };
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? err.code : ERROR_CODES.BROKER_UNREACHABLE;
      return {
        ...base,
        reachable: false,
        running: false,
        busy: false,
        state: code === ERROR_CODES.UNAUTHORIZED ? 'UNAUTHORIZED' : 'STOPPED',
        status: null,
        errorCode: code,
      };
    }
  }

  async ensureAutoStarted() {
    if (!this._validation.configured || !this._validation.valid || !this.settings.autoManageBroker) {
      return { action: 'skipped', reason: 'not_enabled_or_unconfigured' };
    }
    const current = await this.inspect();
    if (current.running) {
      return { action: 'attached', managed: current.managed, state: current.state };
    }
    await this.start();
    return { action: 'started', managed: true };
  }

  async start() {
    if (this._managed) return { ok: true, alreadyRunning: true, managed: true, url: this._managed.url };
    if (this._starting) return this._starting;

    this._validation = validateBrokerSettings(this.settings);
    if (!this._validation.configured) {
      throw new Only1GpuError(ERROR_CODES.CONFIG_INVALID, '请先在插件设置中填写 Broker 配置文件路径 (configPath)', {
        retryable: false,
      });
    }
    if (!this._validation.valid) {
      throw new Only1GpuError(ERROR_CODES.CONFIG_INVALID, this._validation.error ?? 'Broker 配置无效', {
        retryable: false,
      });
    }

    this._lastError = null;
    this._starting = (async () => {
      try {
        const probe = await this.inspect();
        if (probe.reachable) {
          return { ok: true, alreadyRunning: true, managed: false, url: probe.url };
        }
        const svc = await this.serviceStarter({
          configPath: this.settings.configPath,
          installSignalHandlers: false,
        });
        this._managed = svc;
        this._log('info', `Managed broker started at ${svc.url}`);
        return { ok: true, alreadyRunning: false, managed: true, url: svc.url };
      } catch (err) {
        this._lastError = err instanceof Error ? err.message : String(err);
        this._log('warn', `Failed to start managed broker: ${this._lastError}`);
        throw err;
      } finally {
        this._starting = null;
      }
    })();
    return this._starting;
  }

  /**
   * Stop the managed broker.
   * Refuses while a batch is actively running unless force=true.
   */
  async stop({ force = false } = {}) {
    if (!this._managed) {
      const probe = await this.inspect();
      if (probe.running) {
        return {
          ok: false,
          external: true,
          running: true,
          message: '当前运行的是外部启动的 Broker（非本插件托管），请在对应命令行窗口手动停止。',
        };
      }
      return { ok: true, alreadyStopped: true };
    }

    const status = await this._managed.broker.getPublicStatus();
    if (ACTIVE_STATES.has(status.state) && !force) {
      return {
        ok: false,
        busy: true,
        running: true,
        state: status.state,
        activeBatch: status.activeBatch ?? null,
        message: `Broker 正在执行任务（状态：${status.state}），请等待完成或确认强制停止。`,
      };
    }

    this._stopping = true;
    try {
      const svc = this._managed;
      this._managed = null;
      await svc.stop();
      this._log('info', 'Managed broker stopped');
      return { ok: true, stopped: true };
    } finally {
      this._stopping = false;
    }
  }

  async restart({ force = false } = {}) {
    const stopRes = await this.stop({ force });
    if (!stopRes.ok) return stopRes;
    if (!this._validation.configured || !this._validation.valid) {
      return { ok: false, message: this._validation.error ?? '未配置有效的 configPath' };
    }
    return this.start();
  }

  /**
   * Check whether applying `nextRaw` requires prompting the user to stop a running Broker.
   */
  async planConfigChange(nextRaw) {
    const next = normalizePluginSettings(nextRaw);
    const validation = validateBrokerSettings(next);
    if (next.configPath && !validation.valid) {
      return {
        ok: false,
        invalidConfig: true,
        error: validation.error,
        next,
        validation,
      };
    }
    const changed = didBrokerConfigChange(this.settings, next);
    const status = await this.inspect();
    if (changed && status.running) {
      return {
        ok: true,
        changed: true,
        needsStopConfirm: true,
        next,
        validation,
        broker: status,
      };
    }
    return {
      ok: true,
      changed,
      needsStopConfirm: false,
      next,
      validation,
      broker: status,
    };
  }

  /**
   * Update in-memory settings after config has been saved (or when running without configEditor).
   */
  applySettings(nextRaw) {
    this.settings = normalizePluginSettings(nextRaw);
    this._validation = validateBrokerSettings(this.settings);
    this._lastError = null;
  }

  async dispose() {
    if (this._managed) {
      const svc = this._managed;
      this._managed = null;
      this._stopping = true;
      try {
        await svc.stop();
      } catch (err) {
        this._log('warn', `Error stopping managed broker on unload: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        this._stopping = false;
      }
    }
  }
}
