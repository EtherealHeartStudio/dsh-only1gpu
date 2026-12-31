import { spawn } from 'node:child_process';
import net from 'node:net';
import { ERROR_CODES, Only1GpuError } from '../shared/errors.js';

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function probeTcpPort(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
    socket.connect(port, host);
  });
}

export async function checkHttpHealth(url, timeoutMs = 3000, headers = {}) {
  if (!url) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'GET', headers, signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function invokeHook(hook, label) {
  if (!hook || !hook.url) return { ok: true, skipped: true };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), hook.timeoutMs ?? 15000);
  try {
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
    };
    if (hook.body !== null && hook.body !== undefined) {
      init.body = JSON.stringify(hook.body);
    }
    const res = await fetch(hook.url, init);
    if (!res.ok) {
      throw new Only1GpuError(
        ERROR_CODES.INTERNAL_ERROR,
        `${label} hook returned HTTP ${res.status}`,
        { retryable: false },
      );
    }
    return { ok: true, status: res.status };
  } catch (err) {
    if (err instanceof Only1GpuError) throw err;
    throw new Only1GpuError(
      ERROR_CODES.INTERNAL_ERROR,
      `${label} hook failed: ${err instanceof Error ? err.message : String(err)}`,
      { retryable: false, cause: err },
    );
  } finally {
    clearTimeout(timer);
  }
}

function runArgvCommand(cmdSpec, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const [bin, ...args] = cmdSpec.argv;
    const child = spawn(bin, args, {
      cwd: cmdSpec.cwd,
      env: { ...process.env, ...cmdSpec.env },
      shell: false,
      stdio: 'ignore',
      windowsHide: true,
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      terminateChild(child).finally(() => {
        reject(new Only1GpuError(ERROR_CODES.TIMEOUT, `Command timed out: ${bin}`, { retryable: false }));
      });
    }, timeoutMs);

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Only1GpuError(ERROR_CODES.INTERNAL_ERROR, `Failed to spawn ${bin}: ${err.message}`, { cause: err }));
    });
    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function terminateChild(child, graceMs = 5000) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const exited = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), graceMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  if (!exited && child.exitCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already dead.
    }
  }
}

/**
 * Safe process and health controller for resident and worker services.
 * Never uses shell:true; tracks spawned child PIDs for graceful teardown.
 */
export class ProcessController {
  constructor() {
    /** @type {Map<string, import('node:child_process').ChildProcess>} */
    this.managed = new Map();
  }

  isManaged(key) {
    const child = this.managed.get(key);
    return Boolean(child && child.exitCode === null);
  }

  async isHealthy(service) {
    if (service.healthUrl) {
      return checkHttpHealth(service.healthUrl, 2500, service.headers ?? {});
    }
    if (service.baseUrl) {
      try {
        const u = new URL(service.baseUrl);
        const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
        return probeTcpPort(u.hostname, port, 1500);
      } catch {
        return false;
      }
    }
    return this.isManaged(service._key);
  }

  async waitForHealth(service, expected, timeoutMs) {
    const pollMs = service.pollIntervalMs ?? 500;
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const ok = await this.isHealthy(service);
      if (ok === expected) return true;
      if (Date.now() >= deadline) return false;
      await sleep(Math.min(pollMs, Math.max(20, deadline - Date.now())));
    }
  }

  async start(key, service, options = {}) {
    const svc = { ...service, _key: key };

    if (await this.isHealthy(svc)) {
      if (options.runPostStartHook && svc.postStartHook) {
        await invokeHook(svc.postStartHook, `${key}.postStartHook`);
      }
      return { started: false, alreadyHealthy: true };
    }

    if (svc.startCommand) {
      const [bin, ...args] = svc.startCommand.argv;
      const child = spawn(bin, args, {
        cwd: svc.startCommand.cwd,
        env: { ...process.env, ...svc.startCommand.env },
        shell: false,
        stdio: 'ignore',
        windowsHide: true,
      });
      this.managed.set(key, child);
      child.once('exit', () => {
        if (this.managed.get(key) === child) {
          this.managed.delete(key);
        }
      });
    }

    if (svc.healthUrl || svc.baseUrl) {
      const ok = await this.waitForHealth(svc, true, svc.startTimeoutMs ?? 120000);
      if (!ok) {
        throw new Only1GpuError(
          key === 'resident' ? ERROR_CODES.RESIDENT_RESTORE_FAILED : ERROR_CODES.WORKER_START_FAILED,
          `Service "${key}" did not become healthy within ${svc.startTimeoutMs ?? 120000}ms`,
          { retryable: false },
        );
      }
    }

    if (options.runPostStartHook && svc.postStartHook) {
      await invokeHook(svc.postStartHook, `${key}.postStartHook`);
    }

    return { started: Boolean(svc.startCommand), alreadyHealthy: false };
  }

  async stop(key, service, options = {}) {
    const svc = { ...service, _key: key };

    if (options.runPreStopHook && svc.preStopHook) {
      await invokeHook(svc.preStopHook, `${key}.preStopHook`);
    }

    if (svc.stopCommand) {
      const res = await runArgvCommand(svc.stopCommand, svc.stopTimeoutMs ?? 30000);
      if (res.code !== 0 && res.code !== null) {
        throw new Only1GpuError(
          key === 'resident' ? ERROR_CODES.RESIDENT_STOP_FAILED : ERROR_CODES.WORKER_STOP_FAILED,
          `Stop command for "${key}" exited with code ${res.code}`,
          { retryable: false },
        );
      }
    }

    const child = this.managed.get(key);
    if (child) {
      await terminateChild(child, Math.min(8000, svc.stopTimeoutMs ?? 30000));
      this.managed.delete(key);
    }

    if (svc.healthUrl || svc.baseUrl) {
      const stopped = await this.waitForHealth(svc, false, svc.stopTimeoutMs ?? 30000);
      if (!stopped) {
        throw new Only1GpuError(
          key === 'resident' ? ERROR_CODES.RESIDENT_STOP_FAILED : ERROR_CODES.WORKER_STOP_FAILED,
          `Service "${key}" remained healthy after stop timeout (${svc.stopTimeoutMs ?? 30000}ms)`,
          { retryable: false },
        );
      }
    }

    return { stopped: true };
  }
}
