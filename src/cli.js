#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { startBrokerService, quietSqliteExperimentalWarning } from './broker/service.js';
import { BrokerClient } from './plugin/client.js';
import { runDoctor } from './plugin/doctor.js';
import { loadConfig } from './shared/config.js';

quietSqliteExperimentalWarning();

function parseArgs(argv) {
  const args = [...argv];
  const command = args.shift() ?? 'help';
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--config' || token === '-c') {
      flags.config = args[++i];
    } else if (token === '--batch') {
      flags.batchId = args[++i];
    } else if (token === '--profile') {
      flags.profilePath = args[++i];
    } else if (token === '--url') {
      flags.url = args[++i];
    } else if (token === '--token-file') {
      flags.tokenFile = args[++i];
    }
  }
  return { command, flags };
}

function makeClient(flags) {
  let config = null;
  if (flags.config) config = loadConfig(flags.config);
  const url = flags.url
    ?? (config ? `http://${config.listen.host}:${config.listen.port}` : 'http://127.0.0.1:17890');
  const tokenFile = flags.tokenFile ?? config?.listen.tokenFile ?? null;
  const tokenEnv = config?.listen.tokenEnv ?? 'ONLY1GPU_TOKEN';
  return new BrokerClient({ url, tokenFile, tokenEnv });
}

function printHelp() {
  console.log(`Usage: only1gpu-broker <command> [options]

Commands:
  start --config <path>            Start the local GPU broker daemon
  status [--config <path>]         Print strictly redacted status snapshot
  doctor [--config <path>]         Read-only environment and privacy check
  pause [--batch <id>]             Pause active or specified batch
  resume [--batch <id>]            Resume paused or interrupted batch
  cancel --batch <id>              Cancel a batch locally and restore resident
`);
}

export async function main(argv = process.argv.slice(2)) {
  const { command, flags } = parseArgs(argv);

  if (command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return 0;
  }

  if (command === 'start') {
    if (!flags.config) {
      console.error('Error: --config <path> is required for start');
      return 1;
    }
    const svc = await startBrokerService({ configPath: flags.config });
    console.log(JSON.stringify({
      status: 'started',
      url: svc.url,
      reconciledBatches: svc.reconciled.length,
      tokenFile: svc.config.listen.tokenFile,
    }, null, 2));
    return 0;
  }

  if (command === 'doctor') {
    const report = await runDoctor({
      configPath: flags.config,
      profilePath: flags.profilePath,
      brokerUrl: flags.url,
      tokenFile: flags.tokenFile,
    });
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }

  const client = makeClient(flags);

  if (command === 'status') {
    console.log(JSON.stringify(await client.getStatus(), null, 2));
    return 0;
  }

  if (command === 'pause') {
    console.log(JSON.stringify(await client.pause(flags.batchId), null, 2));
    return 0;
  }

  if (command === 'resume') {
    console.log(JSON.stringify(await client.resume(flags.batchId), null, 2));
    return 0;
  }

  if (command === 'cancel') {
    console.log(JSON.stringify(await client.cancelBatch(flags.batchId), null, 2));
    return 0;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      if (code !== 0) process.exit(code);
    },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
