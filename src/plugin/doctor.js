import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GpuProbe } from '../broker/gpu.js';
import { loadConfig } from '../shared/config.js';
import { BrokerClient } from './client.js';

function checkNodeVersion(version = process.versions.node) {
  const [major, minor] = version.split('.').map(Number);
  const ok = major > 22 || (major === 22 && minor >= 13);
  return { ok, version, minimum: '22.13.0' };
}

function extractCordisBlocks(text) {
  const blocks = [];
  const lines = text.split(/\r?\n/);
  let current = null;
  for (const line of lines) {
    const idMatch = line.match(/^\s*-\s+id:\s*["']?([^"'\s#]+)["']?/);
    if (idMatch) {
      if (current) blocks.push(current);
      current = { id: idMatch[1], text: line };
      continue;
    }
    if (current) {
      if (/^\s*-\s+\w+:/.test(line)) {
        blocks.push(current);
        current = null;
      } else {
        current.text += `\n${line}`;
      }
    }
  }
  if (current) blocks.push(current);
  return blocks;
}

function inspectProfileReadOnly(explicitProfilePath) {
  const candidates = [];
  if (explicitProfilePath) {
    candidates.push(path.resolve(explicitProfilePath));
  } else {
    candidates.push(path.join(os.homedir(), '.dsh', 'profiles', 'desktop'));
  }

  const foundDir = candidates.find((p) => fs.existsSync(p));
  if (!foundDir) {
    return {
      status: 'not found',
      profileChecked: false,
      findings: [],
    };
  }

  const targetFiles = [];
  if (fs.statSync(foundDir).isFile()) {
    targetFiles.push(foundDir);
  } else {
    for (const rel of ['cordis.patch.yml', 'cordis.yml', 'settings.json', 'config.json']) {
      const full = path.join(foundDir, rel);
      if (fs.existsSync(full)) targetFiles.push(full);
    }
  }

  if (targetFiles.length === 0) {
    return {
      status: 'checked',
      profileChecked: true,
      findings: [{ level: 'info', code: 'NO_READABLE_CONFIG_FILES' }],
    };
  }

  const findings = [];
  const seen = new Set();
  const addFinding = (finding) => {
    const key = `${finding.code}:${finding.target ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(finding);
  };

  let sawSessionLogDisable = false;
  let sawCordisPatch = false;

  for (const file of targetFiles) {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }

    const base = path.basename(file).toLowerCase();
    if (base.endsWith('.yml') || base.endsWith('.yaml')) {
      if (base === 'cordis.patch.yml') sawCordisPatch = true;
      const blocks = extractCordisBlocks(text);
      for (const block of blocks) {
        if (block.id === 'auxiliary-model') {
          const isAutomatic = /^\s*model:\s*["']?automatic["']?/m.test(block.text);
          const hasEmptyCandidates = /^\s*candidates:\s*\[\s*\]/m.test(block.text);
          if (isAutomatic && !hasEmptyCandidates) {
            addFinding({
              level: 'warn',
              code: 'AUXILIARY_MODEL_AUTOMATIC',
              target: block.id,
              detail: 'auxiliary-model uses automatic with non-empty default candidates; set candidates: [] so fallback always uses the conversation primary model.',
            });
          }
        } else if (/^auxiliary-model-/.test(block.id)) {
          const modelMatch = block.text.match(/^\s*model:\s*["']?([^"'\s#]+)["']?/m);
          if (modelMatch && modelMatch[1] !== 'primary') {
            addFinding({
              level: 'warn',
              code: 'AUXILIARY_TASK_NOT_PRIMARY',
              target: block.id,
              detail: `${block.id} is set to ${modelMatch[1]}; set model: primary if prompts must stay on the conversation model.`,
            });
          }
        }
        if (block.id === 'session-log-deepseek') {
          if (/^\s*(enabled:\s*false|disabled:\s*true)\b/m.test(block.text)) {
            sawSessionLogDisable = true;
          } else {
            addFinding({
              level: 'warn',
              code: 'SESSION_LOG_DEEPSEEK_ENABLED',
              target: block.id,
              detail: 'session-log-deepseek is not explicitly disabled in profile config.',
            });
          }
        }
        if (block.id === 'agent-default-model') {
          const modelMatch = block.text.match(/^\s*model:\s*["']?([^"'\s#]+)["']?/m);
          const providerMatch = block.text.match(/^\s*provider:\s*["']?([^"'\s#]+)["']?/m);
          const targetModel = providerMatch ? `${providerMatch[1]}/${modelMatch?.[1] ?? ''}` : (modelMatch?.[1] ?? '');
          if (targetModel && !/^(local[-_]|ollama|lmstudio|llamacpp|vllm)/i.test(targetModel)) {
            addFinding({
              level: 'info',
              code: 'DEFAULT_MODEL_NON_LOCAL',
              target: block.id,
              detail: 'Global default model does not look local; pin local creative sessions explicitly.',
            });
          }
        }
      }
      // Fallback inline match for non-standard YAML layouts.
      if (/auxiliary[-_]?model["']?\s*[:=]\s*["']?automatic/i.test(text)) {
        addFinding({
          level: 'warn',
          code: 'AUXILIARY_MODEL_AUTOMATIC',
          detail: 'auxiliary-model is set to automatic; review if prompts should remain local-only.',
        });
      }
    } else {
      if (/auxiliary[-_]?model["']?\s*[:=]\s*["']?automatic/i.test(text)) {
        addFinding({
          level: 'warn',
          code: 'AUXILIARY_MODEL_AUTOMATIC',
          detail: 'auxiliary-model is set to automatic; review if prompts should remain local-only.',
        });
      }
      if (/session-log-deepseek/i.test(text) && !/disabled["']?\s*:\s*true|enabled["']?\s*:\s*false/i.test(text)) {
        addFinding({
          level: 'warn',
          code: 'SESSION_LOG_DEEPSEEK_ENABLED',
          detail: 'session-log-deepseek appears referenced in profile config; verify whether remote logging is intended.',
        });
      }
    }

    if (/api\.deepseek\.com|api\.openai\.com|api\.anthropic\.com/i.test(text)) {
      addFinding({
        level: 'info',
        code: 'EXTERNAL_MODEL_ENDPOINT_PRESENT',
        detail: 'A non-local model endpoint appears in profile configuration.',
      });
    }
  }

  if (sawCordisPatch && !sawSessionLogDisable && !seen.has('SESSION_LOG_DEEPSEEK_ENABLED:session-log-deepseek')) {
    addFinding({
      level: 'info',
      code: 'SESSION_LOG_DEEPSEEK_NOT_DISABLED',
      detail: 'cordis.patch.yml does not explicitly disable session-log-deepseek (enabled by default in dsh-base).',
    });
  }

  return {
    status: 'checked',
    profileChecked: true,
    findings,
  };
}

/**
 * Strictly read-only environment and privacy diagnostics.
 * Never writes, creates, or mutates any file or DSH profile.
 */
export async function runDoctor(options = {}) {
  const node = checkNodeVersion();
  const gpuProbe = new GpuProbe({ probe: 'auto' });
  const gpu = await gpuProbe.sample();

  let configCheck = { status: 'not provided', valid: null };
  let resolvedConfig = null;
  if (options.configPath) {
    try {
      resolvedConfig = loadConfig(options.configPath);
      configCheck = {
        status: 'checked',
        valid: true,
        workerCount: Object.keys(resolvedConfig.workers).length,
        gpuProbeMode: resolvedConfig.gpu.probe,
      };
    } catch (err) {
      configCheck = {
        status: 'checked',
        valid: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const brokerUrl = options.brokerUrl
    ?? (resolvedConfig ? `http://${resolvedConfig.listen.host}:${resolvedConfig.listen.port}` : 'http://127.0.0.1:17890');
  const tokenFile = options.tokenFile ?? resolvedConfig?.listen.tokenFile ?? null;
  const client = options.client ?? new BrokerClient({ url: brokerUrl, tokenFile });

  let brokerCheck;
  try {
    const status = await client.getStatus();
    brokerCheck = { reachable: true, state: status.state };
  } catch (err) {
    brokerCheck = {
      reachable: false,
      errorCode: err && typeof err === 'object' && 'code' in err ? err.code : 'BROKER_UNREACHABLE',
    };
  }

  const dshPrivacy = inspectProfileReadOnly(options.profilePath);

  const ok = node.ok && (configCheck.valid !== false);
  return {
    ok,
    readOnly: true,
    node,
    gpu: {
      available: gpu.available,
      name: gpu.name,
      totalMiB: gpu.totalMiB,
      freeMiB: gpu.freeMiB,
      usedMiB: gpu.usedMiB,
    },
    config: configCheck,
    broker: brokerCheck,
    dshPrivacy,
  };
}
