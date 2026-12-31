import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyError, ERROR_CODES, Only1GpuError } from '../../shared/errors.js';

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Universal CLI fallback adapter.
 * Writes the job payload to a temp JSON file, passes paths via args placeholders
 * (`{payloadFile}`, `{resultFile}`) and env (`ONLY1GPU_PAYLOAD_FILE`,
 * `ONLY1GPU_RESULT_FILE`), executes with shell:false, and inspects exit code.
 */
export function createCommandAdapter(workerConfig) {
  const baseWorkDir = workerConfig.workDir ?? path.join(os.tmpdir(), 'only1gpu-cmd');

  return {
    type: 'command',
    requiresService: false,

    validateSpec(spec) {
      if (!isPlainObject(spec)) {
        throw new Only1GpuError(
          ERROR_CODES.WORKFLOW_INVALID,
          'Command worker payload must be a JSON object',
          { retryable: false },
        );
      }
    },

    async runJob(spec, context = {}) {
      fs.mkdirSync(baseWorkDir, { recursive: true });
      const tag = `${context.jobId ?? 'job'}-${Date.now()}`;
      const payloadFile = path.join(baseWorkDir, `${tag}.payload.json`);
      const resultFile = path.join(baseWorkDir, `${tag}.result.json`);
      fs.writeFileSync(payloadFile, JSON.stringify(spec, null, 2), 'utf8');

      const [bin, ...rawArgs] = workerConfig.runCommand.argv;
      const args = rawArgs.map((arg) =>
        arg.replaceAll('{payloadFile}', payloadFile).replaceAll('{resultFile}', resultFile),
      );
      const timeoutMs = context.timeoutMs ?? 300000;

      try {
        const execResult = await new Promise((resolve, reject) => {
          const child = spawn(bin, args, {
            cwd: workerConfig.runCommand.cwd,
            env: {
              ...process.env,
              ...workerConfig.runCommand.env,
              ONLY1GPU_PAYLOAD_FILE: payloadFile,
              ONLY1GPU_RESULT_FILE: resultFile,
            },
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });

          let stdout = '';
          let stderr = '';
          const maxCapture = 32768;
          child.stdout?.on('data', (chunk) => {
            if (stdout.length < maxCapture) stdout += chunk.toString('utf8');
          });
          child.stderr?.on('data', (chunk) => {
            if (stderr.length < maxCapture) stderr += chunk.toString('utf8');
          });

          let settled = false;
          const finish = (fn, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (context.signal) context.signal.removeEventListener('abort', onAbort);
            fn(val);
          };

          const onAbort = () => {
            try {
              child.kill('SIGTERM');
            } catch {
              // Ignore.
            }
            finish(
              reject,
              new Only1GpuError(ERROR_CODES.CANCELLED, 'Command job cancelled', { retryable: false }),
            );
          };

          const timer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // Ignore.
            }
            finish(
              reject,
              new Only1GpuError(ERROR_CODES.TIMEOUT, `Command job timed out after ${timeoutMs}ms`, {
                retryable: true,
              }),
            );
          }, timeoutMs);

          if (context.signal) {
            if (context.signal.aborted) {
              onAbort();
              return;
            }
            context.signal.addEventListener('abort', onAbort, { once: true });
          }

          child.once('error', (err) => {
            finish(
              reject,
              new Only1GpuError(ERROR_CODES.WORKER_CRASH, `Failed to spawn ${bin}: ${err.message}`, {
                retryable: false,
                cause: err,
              }),
            );
          });
          child.once('exit', (code, signal) => {
            finish(resolve, { code, signal, stdout, stderr });
          });
        });

        let resultJson = null;
        if (fs.existsSync(resultFile)) {
          try {
            resultJson = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
          } catch {
            resultJson = null;
          }
        }

        if (execResult.code !== 0) {
          const errMsg = (resultJson && (resultJson.error || resultJson.message))
            || execResult.stderr.trim()
            || execResult.stdout.trim()
            || `Command exited with code ${execResult.code}`;
          const classified = classifyError(String(errMsg));
          throw new Only1GpuError(
            classified.code === ERROR_CODES.INTERNAL_ERROR ? ERROR_CODES.WORKFLOW_ERROR : classified.code,
            String(errMsg),
            {
              retryable: resultJson && typeof resultJson.retryable === 'boolean'
                ? resultJson.retryable
                : classified.code === ERROR_CODES.INTERNAL_ERROR || classified.retryable,
            },
          );
        }

        const outputs = Array.isArray(resultJson?.outputs)
          ? resultJson.outputs
          : resultJson !== null
            ? [resultJson]
            : execResult.stdout.trim()
              ? [{ stdout: execResult.stdout.trim() }]
              : [];

        return { status: 'succeeded', outputs };
      } finally {
        for (const f of [payloadFile, resultFile]) {
          try {
            if (fs.existsSync(f)) fs.unlinkSync(f);
          } catch {
            // Best-effort temp cleanup.
          }
        }
      }
    },

    async reconcile() {
      return { status: 'unknown' };
    },

    async cancel() {
      // Handled via AbortSignal in runJob.
    },

    async free() {
      // No resident GPU memory to unload for CLI commands.
    },
  };
}
