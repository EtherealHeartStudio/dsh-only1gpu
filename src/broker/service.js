import { loadConfig } from '../shared/config.js';
import { GpuBroker } from './broker.js';
import { Ledger } from './ledger.js';
import { acquireLock } from './lock.js';
import { createBrokerServer, ensureBrokerToken } from './server.js';

/**
 * Suppress only Node 22's experimental SQLite warning so other warnings stay visible.
 */
export function quietSqliteExperimentalWarning() {
  const original = process.emitWarning;
  process.emitWarning = function patchedEmitWarning(warning, ...args) {
    const type = typeof args[0] === 'string' ? args[0] : (args[0]?.type ?? warning?.name);
    const message = warning instanceof Error ? warning.message : String(warning);
    if (type === 'ExperimentalWarning' && /SQLite/i.test(message)) {
      return;
    }
    return original.call(this, warning, ...args);
  };
}

/**
 * Start the standalone broker service: lock, config, SQLite ledger, token,
 * startup reconciliation, localhost HTTP server, and graceful signal handling.
 */
export async function startBrokerService(options = {}) {
  quietSqliteExperimentalWarning();
  const config = options.config ?? loadConfig(options.configPath);
  const lock = acquireLock(config.lockPath);
  let ledger;
  let server;

  const cleanup = async () => {
    try {
      if (server) {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(() => resolve()));
        server = null;
      }
    } finally {
      try {
        ledger?.close();
      } finally {
        lock.release();
      }
    }
  };

  try {
    ledger = new Ledger(config.dbPath);
    const token = ensureBrokerToken(config.listen.tokenFile, config.listen.tokenEnv);
    const broker = new GpuBroker({
      config,
      ledger,
      gpuProbe: options.gpuProbe,
      processController: options.processController,
      adapterFactory: options.adapterFactory,
    });

    await broker.init();
    const reconciled = await broker.reconcileOnStart();

    server = createBrokerServer({ broker, token });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.listen.port, config.listen.host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : config.listen.port;

    const handleSignal = () => {
      cleanup().finally(() => process.exit(0));
    };
    if (options.installSignalHandlers !== false) {
      process.once('SIGINT', handleSignal);
      process.once('SIGTERM', handleSignal);
    }

    return {
      config,
      broker,
      ledger,
      server,
      lock,
      token,
      port,
      url: `http://${config.listen.host}:${port}`,
      reconciled,
      stop: async () => {
        if (options.installSignalHandlers !== false) {
          process.removeListener('SIGINT', handleSignal);
          process.removeListener('SIGTERM', handleSignal);
        }
        await cleanup();
      },
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
