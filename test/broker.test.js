import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Ledger } from '../src/broker/ledger.js';
import { startBrokerService } from '../src/broker/service.js';
import { BrokerClient } from '../src/plugin/client.js';
import { normalizeConfig } from '../src/shared/config.js';
import { ERROR_CODES } from '../src/shared/errors.js';
import {
  createFakeComfyUiServer,
  createFakeHttpWorkerServer,
  createFakeResidentServer,
  FakeGpuProbe,
  FakeProcessController,
} from './fakes.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function validComfyWorkflow(secretPrompt = 'top-secret-prompt', modelName = 'secret-model-v9.safetensors') {
  return {
    '1': {
      class_type: 'CheckpointLoaderSimple',
      inputs: { ckpt_name: modelName },
    },
    '2': {
      class_type: 'CLIPTextEncode',
      inputs: { text: secretPrompt, clip: ['1', 1] },
    },
  };
}

function makeConfig(dir, residentUrl, comfyUrl, httpUrl, cmdScriptPath, extraRetry = {}) {
  return normalizeConfig(
    {
      dataDir: dir,
      listen: { host: '127.0.0.1', port: 0 },
      gpu: { probe: 'nvidia-smi', freeThresholdMiB: 16000, gateTimeoutMs: 5000, pollIntervalMs: 10 },
      retry: {
        maxAttempts: 3,
        backoffMs: 15,
        jobTimeoutMs: 5000,
        noProgressTimeoutMs: 2000,
        consecutiveFailuresBeforePause: 2,
        ...extraRetry,
      },
      resident: {
        name: 'mock-resident-secret',
        baseUrl: residentUrl,
        healthUrl: `${residentUrl}/health`,
        preStopHook: `${residentUrl}/pre-stop`,
        postStartHook: `${residentUrl}/post-start`,
      },
      defaultWorker: 'comfy',
      workers: {
        comfy: {
          type: 'comfyui',
          baseUrl: comfyUrl,
          healthUrl: `${comfyUrl}/system_stats`,
          freeOnStop: true,
          pollIntervalMs: 15,
        },
        ...(httpUrl
          ? {
              httpWorker: {
                type: 'http',
                submitUrl: `${httpUrl}/jobs`,
                statusUrl: `${httpUrl}/jobs/{jobId}`,
                cancelUrl: `${httpUrl}/jobs/{jobId}/cancel`,
                healthUrl: `${httpUrl}/health`,
                pollIntervalMs: 15,
              },
            }
          : {}),
        ...(cmdScriptPath
          ? {
              cliWorker: {
                type: 'command',
                runCommand: [process.execPath, cmdScriptPath, '{payloadFile}', '{resultFile}'],
                workDir: path.join(dir, 'cmd-work'),
              },
            }
          : {}),
      },
    },
    { baseDir: dir },
  );
}

async function setupHarness(t, options = {}) {
  const dir = makeTmpDir('only1gpu-broker-');
  const resident = await createFakeResidentServer();
  const comfy = await createFakeComfyUiServer();
  const httpWorker = await createFakeHttpWorkerServer();
  const cmdScript = path.join(dir, 'fake-cmd.mjs');
  fs.writeFileSync(
    cmdScript,
    `import fs from 'node:fs';
const [payloadFile, resultFile] = process.argv.slice(2);
const payload = JSON.parse(fs.readFileSync(payloadFile, 'utf8'));
fs.writeFileSync(resultFile, JSON.stringify({ outputs: [{ echoed: payload.value ?? 'ok' }] }));
`,
    'utf8',
  );

  const config = makeConfig(dir, resident.url, comfy.url, httpWorker.url, cmdScript, options.retry);
  const gpuProbe = new FakeGpuProbe();
  const processController = new FakeProcessController({ residentServer: resident, comfyServer: comfy });
  const svc = await startBrokerService({
    config,
    gpuProbe,
    processController,
    installSignalHandlers: false,
  });
  const client = new BrokerClient({ url: svc.url, tokenFile: config.listen.tokenFile });

  t.after(async () => {
    await svc.stop();
    await resident.close();
    await comfy.close();
    await httpWorker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { dir, resident, comfy, httpWorker, config, gpuProbe, processController, svc, client };
}

test('1 & 2. happy path with payload + payloadFile and strict privacy redaction', async (t) => {
  const h = await setupHarness(t);
  const secretPrompt = 'VERY_PRIVATE_PROMPT_TOKEN_XYZ';
  const secretModel = 'PRIVATE_MODEL_CHECKPOINT_99.safetensors';
  const secretClientJob = 'CLIENT_JOB_SECRET_ALPHA';
  const specPath = path.join(h.dir, 'SECRET_PATH_WORKFLOW.json');
  fs.writeFileSync(specPath, JSON.stringify(validComfyWorkflow('FILE_PROMPT_SECRET', secretModel)), 'utf8');

  const summary = await h.client.submitBatch({
    worker: 'comfy',
    jobs: [
      { id: secretClientJob, payload: validComfyWorkflow(secretPrompt, secretModel) },
      { id: 'CLIENT_JOB_SECRET_BETA', payloadFile: specPath },
    ],
  });

  assert.equal(summary.status, 'succeeded');
  assert.equal(summary.residentRestored, true);
  assert.equal(summary.succeededJobs, 2);
  assert.equal(summary.jobs.length, 2);
  assert.equal(summary.jobs[0].clientJobId, secretClientJob);
  assert.equal(summary.jobs[0].outputs[0].kind, 'images');
  assert.deepEqual(h.resident.state.hooks, ['pre-stop', 'post-start']);
  assert.equal(h.comfy.state.freeCalls, 1);
  assert.equal(h.gpuProbe.gateChecks.length >= 2, true);
  assert.deepEqual(h.processController.events, [
    'stop:resident',
    'start:worker:comfy',
    'stop:worker:comfy',
    'start:resident',
  ]);

  // Verify strict privacy redaction on public GET /status and GET /events.
  const pubStatus = await h.client.getStatus();
  const eventsRes = await h.client.getEvents(100);
  const combinedPublic = JSON.stringify({ pubStatus, eventsRes });
  for (const secret of [
    secretPrompt,
    'FILE_PROMPT_SECRET',
    secretModel,
    secretClientJob,
    'CLIENT_JOB_SECRET_BETA',
    'SECRET_PATH_WORKFLOW',
    h.dir,
    'mock-resident-secret',
    'FAKE-GPU-SECRET-NAME',
  ]) {
    assert.equal(
      combinedPublic.includes(secret),
      false,
      `Public surface leaked sensitive value: ${secret}`,
    );
  }
  assert.equal(pubStatus.state, 'RESIDENT_READY');
  assert.equal(pubStatus.resident.ready, true);
});

test('3. retryable OOM error retries up to maxAttempts and succeeds without re-running completed job', async (t) => {
  const h = await setupHarness(t);
  let job2Attempts = 0;
  h.comfy.state.onSubmit = (spec, promptId) => {
    const marker = spec['2'].inputs.text;
    if (marker === 'flaky-job') {
      job2Attempts++;
      if (job2Attempts === 1) {
        h.comfy.state.history.set(promptId, {
          status: {
            status_str: 'error',
            messages: [
              ['execution_error', { exception_type: 'OutOfMemoryError', exception_message: 'CUDA out of memory secret-detail' }],
            ],
          },
          outputs: {},
        });
        return { status: 200, body: { prompt_id: promptId } };
      }
    }
    h.comfy.state.history.set(promptId, {
      status: { status_str: 'success', messages: [] },
      outputs: { '9': { images: [{ filename: `${promptId}.png`, subfolder: '', type: 'output' }] } },
    });
    return { status: 200, body: { prompt_id: promptId } };
  };

  const summary = await h.client.submitBatch({
    worker: 'comfy',
    jobs: [
      { id: 'job1', payload: validComfyWorkflow('stable-job') },
      { id: 'job2', payload: validComfyWorkflow('flaky-job'), maxAttempts: 3 },
    ],
  });

  assert.equal(summary.status, 'succeeded');
  assert.equal(summary.jobs[0].attempts, 1);
  assert.equal(summary.jobs[1].attempts, 2);
  assert.equal(h.comfy.state.submits.length, 3); // 1 for job1, 2 for job2
  assert.equal(h.comfy.state.freeCalls >= 2, true); // free on OOM + free on stop

  // Raw error detail must not leak to public events.
  const eventsText = JSON.stringify(await h.client.getEvents(100));
  assert.equal(eventsText.includes('secret-detail'), false);
});

test('4. non-retryable errors reject UI format / missing file before stopping resident and skip retries on missing model', async (t) => {
  const h = await setupHarness(t);

  // UI-format workflow rejected before touching resident.
  await assert.rejects(
    () => h.client.submitBatch({
      worker: 'comfy',
      jobs: [{ payload: { nodes: [{ id: 1 }], links: [] } }],
    }),
    (err) => err.code === ERROR_CODES.WORKFLOW_INVALID,
  );
  assert.equal(h.resident.state.preStopCalls, 0);

  // Missing payloadFile rejected before touching resident.
  await assert.rejects(
    () => h.client.submitBatch({
      worker: 'comfy',
      jobs: [{ payloadFile: path.join(h.dir, 'does-not-exist.json') }],
    }),
    (err) => err.code === ERROR_CODES.SPEC_FILE_MISSING,
  );
  assert.equal(h.resident.state.preStopCalls, 0);

  // Missing model/node at runtime fails on attempt 1 without retries.
  h.comfy.state.onSubmit = () => ({
    status: 400,
    body: {
      error: { type: 'invalid_prompt', message: 'value_not_in_list: checkpoint not found' },
    },
  });
  const summary = await h.client.submitBatch({
    worker: 'comfy',
    jobs: [{ payload: validComfyWorkflow('missing-model-job'), maxAttempts: 3 }],
  });
  assert.equal(summary.status, 'failed');
  assert.equal(summary.jobs[0].attempts, 1);
  assert.equal(summary.jobs[0].errorCode, ERROR_CODES.MISSING_MODEL_OR_NODE);
  assert.equal(summary.residentRestored, true);
});

test('5. circuit breaker pauses batch and restores resident after consecutive failures', async (t) => {
  const h = await setupHarness(t, { retry: { consecutiveFailuresBeforePause: 2, maxAttempts: 1, backoffMs: 5 } });
  h.comfy.state.onSubmit = (_spec, promptId) => {
    h.comfy.state.history.set(promptId, {
      status: {
        status_str: 'error',
        messages: [['execution_error', { exception_type: 'RuntimeError', exception_message: 'boom' }]],
      },
      outputs: {},
    });
    return { status: 200, body: { prompt_id: promptId } };
  };

  const summary = await h.client.submitBatch({
    worker: 'comfy',
    jobs: [
      { id: 'f1', payload: validComfyWorkflow('a'), maxAttempts: 1 },
      { id: 'f2', payload: validComfyWorkflow('b'), maxAttempts: 1 },
      { id: 'f3', payload: validComfyWorkflow('c'), maxAttempts: 1 },
    ],
  });

  assert.equal(summary.status, 'paused');
  assert.equal(summary.failedJobs, 2);
  assert.equal(summary.pendingJobs, 1);
  assert.equal(summary.residentRestored, true);
  assert.equal((await h.client.getStatus()).state, 'PAUSED');
});

test('6. idempotent crash reconciliation marks finished job succeeded and retries only mid-flight job', async (t) => {
  const dir = makeTmpDir('only1gpu-reconcile-');
  const resident = await createFakeResidentServer();
  const comfy = await createFakeComfyUiServer();
  let svc = null;
  t.after(async () => {
    if (svc) await svc.stop();
    await resident.close();
    await comfy.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const config = makeConfig(dir, resident.url, comfy.url, null, null);
  const ledger = new Ledger(config.dbPath);
  const created = ledger.createBatch({
    workerName: 'comfy',
    workerType: 'comfyui',
    jobs: [
      { clientJobId: 'j1', spec: validComfyWorkflow('already-done'), specHash: 'hash1', maxAttempts: 3 },
      { clientJobId: 'j2', spec: validComfyWorkflow('mid-flight'), specHash: 'hash2', maxAttempts: 3 },
    ],
  });
  ledger.updateBatch(created.batchId, { status: 'running', startedAt: new Date().toISOString() });
  ledger.updateJob(created.jobIds[0], { status: 'running', attempts: 1, workerJobId: 'hist_done_1' });
  ledger.updateJob(created.jobIds[1], { status: 'running', attempts: 1, workerJobId: 'lost_midflight_2' });
  ledger.close();

  // Worker history already contains hist_done_1, but lost_midflight_2 disappeared.
  comfy.state.history.set('hist_done_1', {
    status: { status_str: 'success', messages: [] },
    outputs: { '9': { images: [{ filename: 'recovered.png', subfolder: '', type: 'output' }] } },
  });

  svc = await startBrokerService({
    config,
    gpuProbe: new FakeGpuProbe(),
    processController: new FakeProcessController({ residentServer: resident, comfyServer: comfy }),
    installSignalHandlers: false,
  });

  assert.equal(svc.reconciled.length, 1);
  assert.equal(svc.reconciled[0].recoveredSucceeded, 1);
  assert.equal(svc.reconciled[0].resetPending, 1);

  const client = new BrokerClient({ url: svc.url, tokenFile: config.listen.tokenFile });
  const resumed = await client.resume(created.batchId);
  assert.equal(resumed.status, 'succeeded');
  assert.equal(resumed.jobs[0].outputs[0].filename, 'recovered.png');
  assert.equal(resumed.jobs[1].status, 'succeeded');
  // Only job 2 was submitted to ComfyUI after restart!
  assert.equal(comfy.state.submits.length, 1);
  assert.equal(comfy.state.submits[0].prompt['2'].inputs.text, 'mid-flight');
});

test('7. local cancel interrupts active job and restores resident', async (t) => {
  const h = await setupHarness(t);
  h.comfy.state.onSubmit = (_spec, promptId) => {
    h.comfy.state.queueRunning = [[0, promptId]];
    return { status: 200, body: { prompt_id: promptId } };
  };

  const created = await h.client.submitBatch(
    { worker: 'comfy', jobs: [{ id: 'slow', payload: validComfyWorkflow('slow-job') }] },
    { wait: false },
  );

  // Wait until job actually enters worker queue.
  const deadline = Date.now() + 2000;
  while (h.comfy.state.submits.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(h.comfy.state.submits.length, 1);

  await h.client.cancelBatch(created.batchId);

  let finalBatch;
  const finishDeadline = Date.now() + 3000;
  while (Date.now() < finishDeadline) {
    finalBatch = await h.client.getBatch(created.batchId);
    if (finalBatch.status === 'cancelled') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(finalBatch.status, 'cancelled');
  assert.equal(finalBatch.residentRestored, true);
  assert.equal(h.comfy.state.interruptCalls >= 1, true);
});

test('8. generic HTTP adapter and command adapter execute through the same broker', async (t) => {
  const h = await setupHarness(t);

  const httpSummary = await h.client.submitBatch({
    worker: 'httpWorker',
    jobs: [{ id: 'h1', payload: { tag: 'alpha' } }],
  });
  assert.equal(httpSummary.status, 'succeeded');
  assert.equal(httpSummary.jobs[0].outputs[0].result, 'done:alpha');
  assert.equal(httpSummary.residentRestored, true);

  const cliSummary = await h.client.submitBatch({
    worker: 'cliWorker',
    jobs: [{ id: 'c1', payload: { value: 'hello-cli' } }],
  });
  assert.equal(cliSummary.status, 'succeeded');
  assert.equal(cliSummary.jobs[0].outputs[0].echoed, 'hello-cli');
  assert.equal(cliSummary.residentRestored, true);
});

test('9. bearer token auth is enforced on localhost server', async (t) => {
  const h = await setupHarness(t);

  const noTokenRes = await fetch(`${h.svc.url}/status`);
  assert.equal(noTokenRes.status, 401);

  const wrongTokenRes = await fetch(`${h.svc.url}/status`, {
    headers: { authorization: 'Bearer wrong-token-value' },
  });
  assert.equal(wrongTokenRes.status, 401);

  const okRes = await fetch(`${h.svc.url}/status`, {
    headers: { authorization: `Bearer ${h.svc.token}` },
  });
  assert.equal(okRes.status, 200);
});

test('10. /control/* errors are redacted to fixed error codes without leaking raw messages', async (t) => {
  const h = await setupHarness(t);
  const secretDetail = 'C:\\secret\\local-binary.exe --api-key=TOPSECRET';
  const origRestart = h.svc.broker.restartService.bind(h.svc.broker);
  h.svc.broker.restartService = async () => {
    throw new Error(`spawn failed: ${secretDetail}`);
  };
  t.after(() => {
    h.svc.broker.restartService = origRestart;
  });

  const res = await fetch(`${h.svc.url}/control/restart`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${h.svc.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ service: 'resident' }),
  });
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.error.code, 'INTERNAL_ERROR');
  assert.equal(body.error.message, 'Request failed: INTERNAL_ERROR');
  assert.equal(JSON.stringify(body).includes(secretDetail), false);
  assert.equal(JSON.stringify(body).includes('TOPSECRET'), false);
});
