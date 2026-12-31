import fs from 'node:fs';
import path from 'node:path';
import { classifyError, ERROR_CODES, Only1GpuError, sanitizeErrorCode } from '../shared/errors.js';
import { BROKER_STATES, redactEvent, redactStatus } from '../shared/redact.js';
import { createWorkerAdapter } from './adapters/index.js';
import { GpuProbe } from './gpu.js';
import { hashSpec } from './ledger.js';
import { ProcessController, sleep } from './process.js';

function readPayloadFile(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Only1GpuError(ERROR_CODES.SPEC_FILE_MISSING, 'payloadFile must be a non-empty path', {
      retryable: false,
    });
  }
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Only1GpuError(ERROR_CODES.SPEC_FILE_MISSING, `payloadFile not found: ${resolved}`, {
      retryable: false,
    });
  }
  let raw;
  try {
    raw = fs.readFileSync(resolved, 'utf8');
  } catch (err) {
    throw new Only1GpuError(
      ERROR_CODES.SPEC_FILE_MISSING,
      `failed to read payloadFile: ${err instanceof Error ? err.message : String(err)}`,
      { retryable: false, cause: err },
    );
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Only1GpuError(
      ERROR_CODES.WORKFLOW_INVALID,
      `payloadFile contains invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      { retryable: false, cause: err },
    );
  }
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Only1GpuError(ERROR_CODES.CANCELLED, 'Aborted', { retryable: false }));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new Only1GpuError(ERROR_CODES.CANCELLED, 'Aborted', { retryable: false }));
    };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class GpuBroker {
  /**
   * @param {{
   *   config: ReturnType<import('../shared/config.js').normalizeConfig>,
   *   ledger: import('./ledger.js').Ledger,
   *   gpuProbe?: GpuProbe,
   *   processController?: ProcessController,
   *   adapterFactory?: (workerConfig: any) => any,
   * }} options
   */
  constructor({ config, ledger, gpuProbe, processController, adapterFactory }) {
    this.config = config;
    this.ledger = ledger;
    this.gpuProbe = gpuProbe ?? new GpuProbe(config.gpu);
    this.processController = processController ?? new ProcessController();
    this.adapterFactory = adapterFactory ?? createWorkerAdapter;

    /** @type {Map<string, any>} */
    this.adapters = new Map();
    for (const [name, wCfg] of Object.entries(config.workers)) {
      this.adapters.set(name, this.adapterFactory(wCfg));
    }

    this.startedAtMs = Date.now();
    this.state = BROKER_STATES.IDLE;
    this.stateSince = new Date().toISOString();
    this.lastErrorCode = null;
    this.activeBatchId = null;
    this.activeWorkerName = null;
    this.activeWorkerReady = false;
    this.activeWorkerJobId = null;
    this.residentReady = false;
    this._lease = null;
    this._cancelBatchId = null;
    this._pauseBatchId = null;
    this._activeAbort = null;
    this._mutex = Promise.resolve();
    this._runningPromise = null;
  }

  _withLock(fn) {
    const next = this._mutex.then(fn, fn);
    this._mutex = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  _setState(nextState, eventCode = 'STATE_CHANGED', { batchId = null, jobId = null, meta = {}, level = 'info', messageLocal = null } = {}) {
    this.state = nextState;
    this.stateSince = new Date().toISOString();
    this.ledger.recordEvent({
      level,
      code: eventCode,
      state: nextState,
      batchId: batchId ?? this.activeBatchId,
      jobId,
      meta,
      messageLocal,
    });
  }

  _recordError(code, err, { batchId = null, jobId = null, meta = {} } = {}) {
    const safeCode = sanitizeErrorCode(code) ?? ERROR_CODES.INTERNAL_ERROR;
    this.lastErrorCode = safeCode;
    this.ledger.recordEvent({
      level: 'error',
      code: safeCode,
      state: this.state,
      batchId: batchId ?? this.activeBatchId,
      jobId,
      meta,
      messageLocal: err instanceof Error ? err.message : String(err ?? safeCode),
    });
  }

  _getWorker(name) {
    const workerName = name || this.config.defaultWorker;
    const workerConfig = this.config.workers[workerName];
    const adapter = this.adapters.get(workerName);
    if (!workerConfig || !adapter) {
      throw new Only1GpuError(
        ERROR_CODES.CONFIG_INVALID,
        `Unknown worker "${workerName}"`,
        { retryable: false },
      );
    }
    return { workerName, workerConfig, adapter };
  }

  async init() {
    const healthy = await this.processController.isHealthy(this.config.resident);
    this.residentReady = healthy;
    if (healthy) {
      this._lease = { kind: 'resident' };
      this._setState(BROKER_STATES.RESIDENT_READY, 'BROKER_READY');
    } else {
      this._setState(BROKER_STATES.IDLE, 'BROKER_STARTED');
    }
  }

  /**
   * Reconcile unfinished batches from SQLite on broker startup.
   * Already-succeeded jobs in worker history are marked succeeded without re-submit.
   * Mid-flight or unknown jobs are reset to pending for idempotent retry on resume.
   */
  async reconcileOnStart() {
    return this._withLock(async () => {
      this._setState(BROKER_STATES.RECOVERING, 'RECONCILE_START');
      const unfinished = this.ledger.listUnfinishedBatches();
      const summary = [];

      for (const batch of unfinished) {
        const { adapter } = this._getWorker(batch.workerName);
        const jobs = this.ledger.getJobsForBatch(batch.id);
        let recoveredSucceeded = 0;
        let resetPending = 0;
        let failedCount = 0;

        for (const job of jobs) {
          if (job.status !== 'running') continue;

          if (job.workerJobId) {
            const rec = await adapter.reconcile(job.workerJobId);
            if (rec.status === 'succeeded') {
              this.ledger.updateJob(job.id, {
                status: 'succeeded',
                outputs: rec.outputs ?? [],
                errorCode: null,
                errorLocal: null,
                finishedAt: new Date().toISOString(),
              });
              recoveredSucceeded++;
              this.ledger.recordEvent({
                level: 'info',
                code: 'RECONCILED_SUCCEEDED',
                state: this.state,
                batchId: batch.id,
                jobId: job.id,
              });
              continue;
            }
            if (rec.status === 'cancelled') {
              this.ledger.updateJob(job.id, {
                status: 'cancelled',
                finishedAt: new Date().toISOString(),
              });
              continue;
            }
            if (rec.status === 'failed' && rec.error && !rec.error.retryable) {
              this.ledger.updateJob(job.id, {
                status: 'failed',
                errorCode: rec.error.code,
                errorLocal: rec.error.message,
                finishedAt: new Date().toISOString(),
              });
              failedCount++;
              continue;
            }
          }

          // Interrupted mid-flight: reset to pending so resume retries idempotently.
          this.ledger.updateJob(job.id, {
            status: 'pending',
            workerJobId: null,
            errorCode: null,
            errorLocal: null,
          });
          resetPending++;
          this.ledger.recordEvent({
            level: 'warn',
            code: 'RECONCILED_RETRY_PENDING',
            state: this.state,
            batchId: batch.id,
            jobId: job.id,
          });
        }

        const counts = this.ledger.getBatchCounts(batch.id);
        let nextStatus = batch.status;
        if (counts.pendingJobs === 0 && counts.runningJobs === 0) {
          nextStatus = counts.failedJobs > 0 ? 'failed' : counts.cancelledJobs > 0 ? 'cancelled' : 'succeeded';
          this.ledger.updateBatch(batch.id, {
            status: nextStatus,
            finishedAt: new Date().toISOString(),
          });
        } else if (batch.status === 'running' || batch.status === 'queued') {
          nextStatus = 'interrupted';
          this.ledger.updateBatch(batch.id, { status: 'interrupted' });
        }

        summary.push({
          batchId: batch.id,
          status: nextStatus,
          recoveredSucceeded,
          resetPending,
          failedCount,
        });
      }

      const healthy = await this.processController.isHealthy(this.config.resident);
      this.residentReady = healthy;
      if (healthy) {
        this._lease = { kind: 'resident' };
        this._setState(BROKER_STATES.RESIDENT_READY, 'RECONCILE_DONE', {
          meta: { count: summary.length },
        });
      } else {
        this._setState(BROKER_STATES.IDLE, 'RECONCILE_DONE', {
          meta: { count: summary.length },
        });
      }

      return summary;
    });
  }

  /**
   * Validate input specs BEFORE touching the resident LLM, then persist batch + jobs.
   */
  submitBatch(input) {
    if (!input || typeof input !== 'object') {
      throw new Only1GpuError(ERROR_CODES.WORKFLOW_INVALID, 'Batch input must be an object', {
        retryable: false,
      });
    }
    const { workerName, workerConfig, adapter } = this._getWorker(input.worker);
    if (!Array.isArray(input.jobs) || input.jobs.length === 0) {
      throw new Only1GpuError(ERROR_CODES.WORKFLOW_INVALID, 'Batch must contain a non-empty jobs array', {
        retryable: false,
      });
    }

    const normalizedJobs = [];
    for (let i = 0; i < input.jobs.length; i++) {
      const rawJob = input.jobs[i];
      if (!rawJob || typeof rawJob !== 'object') {
        throw new Only1GpuError(ERROR_CODES.WORKFLOW_INVALID, `jobs[${i}] must be an object`, {
          retryable: false,
        });
      }
      const hasPayload = rawJob.payload !== undefined && rawJob.payload !== null;
      const hasFile = typeof rawJob.payloadFile === 'string' && rawJob.payloadFile.trim().length > 0;
      if (!hasPayload && !hasFile) {
        throw new Only1GpuError(
          ERROR_CODES.WORKFLOW_INVALID,
          `jobs[${i}] must provide either payload or payloadFile`,
          { retryable: false },
        );
      }

      const spec = hasFile ? readPayloadFile(rawJob.payloadFile) : rawJob.payload;
      adapter.validateSpec(spec);

      const maxAttempts = Number.isInteger(rawJob.maxAttempts) && rawJob.maxAttempts >= 1
        ? rawJob.maxAttempts
        : this.config.retry.maxAttempts;
      const timeoutMs = Number.isInteger(rawJob.timeoutMs) && rawJob.timeoutMs >= 100
        ? rawJob.timeoutMs
        : Number.isInteger(input.timeoutMs) && input.timeoutMs >= 100
          ? input.timeoutMs
          : this.config.retry.jobTimeoutMs;

      normalizedJobs.push({
        clientJobId: typeof rawJob.id === 'string' && rawJob.id.length > 0 ? rawJob.id : null,
        spec,
        specHash: hashSpec(spec),
        maxAttempts,
        timeoutMs,
      });
    }

    const created = this.ledger.createBatch({
      workerName,
      workerType: workerConfig.type,
      jobs: normalizedJobs,
    });
    this.ledger.recordEvent({
      level: 'info',
      code: 'BATCH_QUEUED',
      state: this.state,
      batchId: created.batchId,
      meta: { totalJobs: normalizedJobs.length },
    });

    return {
      batchId: created.batchId,
      jobIds: created.jobIds,
      workerName,
      workerType: workerConfig.type,
    };
  }

  async submitAndRunBatch(input) {
    const created = this.submitBatch(input);
    return this.runBatch(created.batchId);
  }

  startBatchAsync(input) {
    const created = this.submitBatch(input);
    const promise = this.runBatch(created.batchId).catch(() => undefined);
    this._runningPromise = promise;
    return created;
  }

  async runBatch(batchId) {
    return this._withLock(() => this._runBatchInternal(batchId));
  }

  async _runBatchInternal(batchId) {
    const batch = this.ledger.getBatch(batchId);
    if (!batch) {
      throw new Only1GpuError(ERROR_CODES.NOT_FOUND, `Batch not found: ${batchId}`, {
        retryable: false,
      });
    }
    if (batch.status === 'succeeded' || batch.status === 'cancelled') {
      return this.ledger.getBatchLocalSummary(batchId);
    }

    const { workerName, workerConfig, adapter } = this._getWorker(batch.workerName);
    this.activeBatchId = batchId;
    this.activeWorkerName = workerName;
    this.activeWorkerReady = false;
    this.activeWorkerJobId = null;
    this._cancelBatchId = null;
    this._pauseBatchId = null;
    this._activeAbort = new AbortController();

    const startedAt = batch.startedAt ?? new Date().toISOString();
    this.ledger.updateBatch(batchId, {
      status: 'running',
      startedAt,
      errorCode: null,
      errorLocal: null,
      residentRestored: null,
    });

    let residentStopped = false;
    let workerStarted = false;
    let pausedByControl = false;
    let pausedByBreaker = false;
    let cancelled = false;
    let batchFailure = null;
    let consecutiveFailures = batch.consecutiveFailures ?? 0;

    try {
      // 1. Stop resident service & invoke optional preStopHook.
      this._setState(BROKER_STATES.SWITCHING_TO_WORKER, 'STOPPING_RESIDENT', { batchId });
      await this.processController.stop('resident', this.config.resident, { runPreStopHook: true });
      this.residentReady = false;
      residentStopped = true;
      this._lease = null;

      // 2. VRAM Gate before starting worker.
      const gpuBeforeWorker = await this.gpuProbe.waitUntilFree(
        this.config.gpu.freeThresholdMiB,
        this.config.gpu.gateTimeoutMs,
        { pollIntervalMs: this.config.gpu.pollIntervalMs, signal: this._activeAbort.signal },
      );
      this.ledger.recordEvent({
        level: 'info',
        code: 'VRAM_GATE_PASSED',
        state: this.state,
        batchId,
        meta: { freeMiB: gpuBeforeWorker.freeMiB ?? undefined, thresholdMiB: this.config.gpu.freeThresholdMiB },
      });

      // 3. Start worker service if required.
      this._lease = { kind: 'worker', workerName, batchId };
      if (adapter.requiresService) {
        await this.processController.start(`worker:${workerName}`, workerConfig);
        workerStarted = true;
      }
      this.activeWorkerReady = true;
      this._setState(BROKER_STATES.RUNNING_BATCH, 'BATCH_RUNNING', { batchId });

      // 4. Execute pending jobs sequentially.
      const jobs = this.ledger.getJobsForBatch(batchId);
      for (const job of jobs) {
        if (job.status === 'succeeded' || job.status === 'cancelled') continue;
        if (this._cancelBatchId === batchId) {
          cancelled = true;
          this.ledger.updateJob(job.id, { status: 'cancelled', finishedAt: new Date().toISOString() });
          continue;
        }
        if (this._pauseBatchId === batchId) {
          pausedByControl = true;
          break;
        }

        const outcome = await this._runSingleJob({
          batchId,
          job,
          workerName,
          workerConfig,
          adapter,
          signal: this._activeAbort.signal,
        });

        if (outcome.status === 'succeeded') {
          consecutiveFailures = 0;
          this.ledger.updateBatch(batchId, { consecutiveFailures: 0 });
          continue;
        }

        if (outcome.status === 'cancelled') {
          cancelled = true;
          continue;
        }

        // Non-retryable input/model errors stop the batch immediately without blind retries.
        if (outcome.nonRetryable) {
          batchFailure = outcome.error;
          break;
        }

        consecutiveFailures++;
        this.ledger.updateBatch(batchId, { consecutiveFailures });
        if (consecutiveFailures >= this.config.retry.consecutiveFailuresBeforePause) {
          pausedByBreaker = true;
          batchFailure = outcome.error;
          this.ledger.recordEvent({
            level: 'warn',
            code: 'CIRCUIT_BREAKER_PAUSED',
            state: this.state,
            batchId,
            jobId: job.id,
            meta: { consecutiveFailures },
          });
          break;
        }
      }

      if (cancelled) {
        for (const j of this.ledger.getJobsForBatch(batchId)) {
          if (j.status === 'pending' || j.status === 'running') {
            this.ledger.updateJob(j.id, { status: 'cancelled', finishedAt: new Date().toISOString() });
          }
        }
      }
    } catch (err) {
      const classified = classifyError(err);
      if (classified.code === ERROR_CODES.CANCELLED || this._cancelBatchId === batchId) {
        cancelled = true;
        for (const j of this.ledger.getJobsForBatch(batchId)) {
          if (j.status === 'pending' || j.status === 'running') {
            this.ledger.updateJob(j.id, { status: 'cancelled', finishedAt: new Date().toISOString() });
          }
        }
      } else {
        batchFailure = err instanceof Only1GpuError
          ? err
          : new Only1GpuError(classified.code, err instanceof Error ? err.message : String(err), {
              retryable: classified.retryable,
            });
        this._recordError(batchFailure.code, batchFailure, { batchId });
      }
    } finally {
      this.activeWorkerJobId = null;
      this.activeWorkerReady = false;
      this._setState(BROKER_STATES.SWITCHING_TO_RESIDENT, 'STOPPING_WORKER', { batchId });

      // Stop worker and optionally unload VRAM.
      if (workerStarted || (adapter.requiresService && this.processController.isManaged(`worker:${workerName}`))) {
        if (workerConfig.freeOnStop && typeof adapter.free === 'function') {
          await adapter.free();
        }
        try {
          await this.processController.stop(`worker:${workerName}`, workerConfig);
        } catch (stopErr) {
          this._recordError(ERROR_CODES.WORKER_STOP_FAILED, stopErr, { batchId });
        }
      } else if (workerConfig.type === 'comfyui' && workerConfig.freeOnStop && typeof adapter.free === 'function') {
        await adapter.free();
      }
      this._lease = null;

      // Wait for VRAM release before restarting resident LLM.
      let vramGateOk = true;
      try {
        await this.gpuProbe.waitUntilFree(
          this.config.gpu.freeThresholdMiB,
          this.config.gpu.gateTimeoutMs,
          { pollIntervalMs: this.config.gpu.pollIntervalMs },
        );
      } catch (vramErr) {
        vramGateOk = false;
        this._recordError(ERROR_CODES.VRAM_GATE_TIMEOUT, vramErr, { batchId });
      }

      // Restore resident LLM even when batch failed, paused, or cancelled.
      let residentRestored = !residentStopped;
      if (residentStopped) {
        try {
          await this.processController.start('resident', this.config.resident, { runPostStartHook: true });
          this.residentReady = true;
          residentRestored = true;
          this._lease = { kind: 'resident' };
          this.ledger.recordEvent({
            level: 'info',
            code: 'RESIDENT_RESTORED',
            state: this.state,
            batchId,
            meta: { restored: true },
          });
        } catch (restoreErr) {
          residentRestored = false;
          this.residentReady = false;
          this._recordError(ERROR_CODES.RESIDENT_RESTORE_FAILED, restoreErr, { batchId });
        }
      } else {
        this.residentReady = await this.processController.isHealthy(this.config.resident);
        if (this.residentReady) this._lease = { kind: 'resident' };
      }

      // Determine final batch status.
      const counts = this.ledger.getBatchCounts(batchId);
      let finalBatchStatus;
      let finishTs = null;
      if (cancelled) {
        finalBatchStatus = 'cancelled';
        finishTs = new Date().toISOString();
      } else if (pausedByBreaker || pausedByControl) {
        finalBatchStatus = 'paused';
      } else if (batchFailure) {
        finalBatchStatus = 'failed';
        finishTs = new Date().toISOString();
      } else if (counts.failedJobs > 0) {
        finalBatchStatus = 'failed';
        finishTs = new Date().toISOString();
      } else {
        finalBatchStatus = 'succeeded';
        finishTs = new Date().toISOString();
      }

      this.ledger.updateBatch(batchId, {
        status: finalBatchStatus,
        errorCode: batchFailure ? batchFailure.code : null,
        errorLocal: batchFailure ? batchFailure.message : null,
        residentRestored,
        finishedAt: finishTs,
      });

      this.activeBatchId = null;
      this.activeWorkerName = null;
      this._activeAbort = null;
      this._cancelBatchId = null;
      this._pauseBatchId = null;

      if (!residentRestored || !vramGateOk) {
        this._setState(BROKER_STATES.RECOVERING, 'BATCH_FINISHED_DEGRADED', {
          batchId,
          level: 'error',
          meta: { restored: residentRestored },
        });
      } else if (pausedByBreaker || pausedByControl) {
        this._setState(BROKER_STATES.PAUSED, 'BATCH_PAUSED', {
          batchId,
          level: 'warn',
          meta: {
            succeededJobs: counts.succeededJobs,
            failedJobs: counts.failedJobs,
            pendingJobs: counts.pendingJobs,
          },
        });
      } else {
        this._setState(
          this.residentReady ? BROKER_STATES.RESIDENT_READY : BROKER_STATES.IDLE,
          'BATCH_FINISHED',
          {
            batchId,
            level: finalBatchStatus === 'succeeded' ? 'info' : 'warn',
            meta: {
              succeededJobs: counts.succeededJobs,
              failedJobs: counts.failedJobs,
              cancelledJobs: counts.cancelledJobs,
            },
          },
        );
      }
    }

    return this.ledger.getBatchLocalSummary(batchId);
  }

  async _runSingleJob({ batchId, job, workerName, workerConfig, adapter, signal }) {
    const maxAttempts = job.maxAttempts ?? this.config.retry.maxAttempts;
    const jobTimeoutMs = job.timeoutMs ?? this.config.retry.jobTimeoutMs;
    const noProgressTimeoutMs = this.config.retry.noProgressTimeoutMs;
    let attempts = job.attempts ?? 0;

    while (attempts < maxAttempts) {
      if (signal.aborted || this._cancelBatchId === batchId) {
        this.ledger.updateJob(job.id, { status: 'cancelled', finishedAt: new Date().toISOString() });
        return { status: 'cancelled' };
      }

      attempts++;
      const attemptStart = Date.now();
      this.ledger.updateJob(job.id, {
        status: 'running',
        attempts,
        startedAt: job.startedAt ?? new Date().toISOString(),
        errorCode: null,
        errorLocal: null,
      });
      this.ledger.recordEvent({
        level: 'info',
        code: 'JOB_ATTEMPT_START',
        state: this.state,
        batchId,
        jobId: job.id,
        meta: { attempt: attempts, maxAttempts },
      });

      try {
        let result;
        if (typeof adapter.runJob === 'function') {
          result = await adapter.runJob(job.spec, {
            batchId,
            jobId: job.id,
            timeoutMs: jobTimeoutMs,
            signal,
          });
        } else {
          const submitted = await adapter.submit(job.spec, { batchId, jobId: job.id });
          this.activeWorkerJobId = submitted.workerJobId;
          this.ledger.updateJob(job.id, { workerJobId: submitted.workerJobId });
          result = await this._pollAdapterJob({
            adapter,
            workerJobId: submitted.workerJobId,
            pollIntervalMs: workerConfig.pollIntervalMs ?? 500,
            jobTimeoutMs,
            noProgressTimeoutMs,
            signal,
          });
          this.activeWorkerJobId = null;
        }

        if (result.status === 'cancelled') {
          this.ledger.updateJob(job.id, { status: 'cancelled', finishedAt: new Date().toISOString() });
          return { status: 'cancelled' };
        }

        this.ledger.updateJob(job.id, {
          status: 'succeeded',
          outputs: result.outputs ?? [],
          finishedAt: new Date().toISOString(),
        });
        this.ledger.recordEvent({
          level: 'info',
          code: 'JOB_SUCCEEDED',
          state: this.state,
          batchId,
          jobId: job.id,
          meta: { attempt: attempts, durationMs: Date.now() - attemptStart },
        });
        return { status: 'succeeded' };
      } catch (err) {
        this.activeWorkerJobId = null;
        const classified = classifyError(err);
        const normalizedErr = err instanceof Only1GpuError
          ? err
          : new Only1GpuError(classified.code, err instanceof Error ? err.message : String(err), {
              retryable: classified.retryable,
            });

        if (normalizedErr.code === ERROR_CODES.CANCELLED || this._cancelBatchId === batchId) {
          this.ledger.updateJob(job.id, { status: 'cancelled', finishedAt: new Date().toISOString() });
          return { status: 'cancelled' };
        }

        this._recordError(normalizedErr.code, normalizedErr, {
          batchId,
          jobId: job.id,
          meta: { attempt: attempts, maxAttempts, retryable: normalizedErr.retryable },
        });

        const nonRetryable = classified.category === 'non_retryable' || !normalizedErr.retryable;
        if (nonRetryable || attempts >= maxAttempts) {
          this.ledger.updateJob(job.id, {
            status: 'failed',
            errorCode: normalizedErr.code,
            errorLocal: normalizedErr.message,
            finishedAt: new Date().toISOString(),
          });
          return { status: 'failed', error: normalizedErr, nonRetryable };
        }

        // Retryable recovery actions before next attempt.
        if (normalizedErr.code === ERROR_CODES.OOM && typeof adapter.free === 'function') {
          await adapter.free();
        }
        if (
          normalizedErr.code === ERROR_CODES.WORKER_CRASH
          && adapter.requiresService
          && workerConfig.startCommand
        ) {
          try {
            await this.processController.stop(`worker:${workerName}`, workerConfig);
          } catch {
            // Proceed to restart.
          }
          await this.processController.start(`worker:${workerName}`, workerConfig);
        }

        this.ledger.updateJob(job.id, {
          status: 'pending',
          workerJobId: null,
          errorCode: normalizedErr.code,
          errorLocal: normalizedErr.message,
        });
        await sleepAbortable(this.config.retry.backoffMs, signal);
      }
    }

    const fallbackErr = new Only1GpuError(ERROR_CODES.WORKFLOW_ERROR, 'Job exhausted retries', {
      retryable: false,
    });
    this.ledger.updateJob(job.id, {
      status: 'failed',
      errorCode: fallbackErr.code,
      errorLocal: fallbackErr.message,
      finishedAt: new Date().toISOString(),
    });
    return { status: 'failed', error: fallbackErr, nonRetryable: false };
  }

  async _pollAdapterJob({ adapter, workerJobId, pollIntervalMs, jobTimeoutMs, noProgressTimeoutMs, signal }) {
    const start = Date.now();
    let lastProgressAt = start;
    let lastProgressValue = null;
    let unknownCount = 0;

    while (true) {
      if (signal.aborted) {
        await adapter.cancel(workerJobId);
        return { status: 'cancelled' };
      }

      const now = Date.now();
      if (now - start > jobTimeoutMs) {
        await adapter.cancel(workerJobId);
        throw new Only1GpuError(ERROR_CODES.TIMEOUT, `Job ${workerJobId} timed out after ${jobTimeoutMs}ms`, {
          retryable: true,
        });
      }

      const polled = await adapter.poll(workerJobId);
      if (polled.status === 'succeeded' || polled.status === 'cancelled') {
        return polled;
      }

      if (polled.status === 'running') {
        unknownCount = 0;
        if (polled.progress !== null && polled.progress !== undefined) {
          if (polled.progress !== lastProgressValue) {
            lastProgressValue = polled.progress;
            lastProgressAt = Date.now();
          }
        } else if (polled.active) {
          // Heartbeat active without numeric progress still counts as alive unless stalled beyond noProgressTimeoutMs.
          if (Date.now() - lastProgressAt > noProgressTimeoutMs) {
            await adapter.cancel(workerJobId);
            throw new Only1GpuError(
              ERROR_CODES.NO_PROGRESS,
              `Job ${workerJobId} made no progress for ${noProgressTimeoutMs}ms`,
              { retryable: true },
            );
          }
        }
      } else if (polled.status === 'unknown') {
        unknownCount++;
        if (unknownCount >= 3) {
          throw new Only1GpuError(
            ERROR_CODES.WORKER_CRASH,
            `Job ${workerJobId} disappeared from worker history and queue`,
            { retryable: true },
          );
        }
      }

      await sleepAbortable(pollIntervalMs, signal);
    }
  }

  async pauseBatch(batchId) {
    const targetId = batchId ?? this.activeBatchId;
    if (targetId && targetId === this.activeBatchId) {
      this._pauseBatchId = targetId;
      this.ledger.recordEvent({
        level: 'info',
        code: 'PAUSE_REQUESTED',
        state: this.state,
        batchId: targetId,
      });
      return { ok: true, batchId: targetId, pending: true };
    }
    if (targetId) {
      const batch = this.ledger.getBatch(targetId);
      if (!batch) {
        throw new Only1GpuError(ERROR_CODES.NOT_FOUND, `Batch not found: ${targetId}`, {
          retryable: false,
        });
      }
      if (batch.status === 'queued' || batch.status === 'interrupted') {
        this.ledger.updateBatch(targetId, { status: 'paused' });
      }
      this._setState(BROKER_STATES.PAUSED, 'PAUSED', { batchId: targetId });
      return { ok: true, batchId: targetId, status: 'paused' };
    }
    this._setState(BROKER_STATES.PAUSED, 'PAUSED');
    return { ok: true, status: 'paused' };
  }

  async resumeBatch(batchId) {
    let targetId = batchId;
    if (!targetId) {
      const unfinished = this.ledger.listUnfinishedBatches();
      const candidate = unfinished.find((b) => b.status === 'paused' || b.status === 'interrupted' || b.status === 'queued');
      targetId = candidate?.id ?? null;
    }
    if (!targetId) {
      this.residentReady = await this.processController.isHealthy(this.config.resident);
      this._setState(this.residentReady ? BROKER_STATES.RESIDENT_READY : BROKER_STATES.IDLE, 'RESUMED');
      return { ok: true, batchId: null, state: this.state };
    }
    const batch = this.ledger.getBatch(targetId);
    if (!batch) {
      throw new Only1GpuError(ERROR_CODES.NOT_FOUND, `Batch not found: ${targetId}`, {
        retryable: false,
      });
    }
    this.ledger.updateBatch(targetId, { consecutiveFailures: 0 });
    return this.runBatch(targetId);
  }

  async cancelBatch(batchId) {
    const targetId = batchId ?? this.activeBatchId;
    if (!targetId) {
      throw new Only1GpuError(ERROR_CODES.NOT_FOUND, 'No active or specified batch to cancel', {
        retryable: false,
      });
    }
    const batch = this.ledger.getBatch(targetId);
    if (!batch) {
      throw new Only1GpuError(ERROR_CODES.NOT_FOUND, `Batch not found: ${targetId}`, {
        retryable: false,
      });
    }
    if (targetId === this.activeBatchId) {
      this._cancelBatchId = targetId;
      this._activeAbort?.abort();
      if (this.activeWorkerName && this.activeWorkerJobId) {
        const { adapter } = this._getWorker(this.activeWorkerName);
        await adapter.cancel(this.activeWorkerJobId);
      }
      this.ledger.recordEvent({
        level: 'warn',
        code: 'CANCEL_REQUESTED',
        state: this.state,
        batchId: targetId,
      });
      return { ok: true, batchId: targetId, pending: true };
    }

    for (const j of this.ledger.getJobsForBatch(targetId)) {
      if (j.status === 'pending' || j.status === 'running') {
        this.ledger.updateJob(j.id, { status: 'cancelled', finishedAt: new Date().toISOString() });
      }
    }
    this.ledger.updateBatch(targetId, {
      status: 'cancelled',
      finishedAt: new Date().toISOString(),
    });
    this.ledger.recordEvent({
      level: 'warn',
      code: 'BATCH_CANCELLED',
      state: this.state,
      batchId: targetId,
    });
    return { ok: true, batchId: targetId, status: 'cancelled' };
  }

  async retryJob(jobId) {
    const job = this.ledger.getJob(jobId);
    if (!job) {
      throw new Only1GpuError(ERROR_CODES.NOT_FOUND, `Job not found: ${jobId}`, {
        retryable: false,
      });
    }
    this.ledger.updateJob(jobId, {
      status: 'pending',
      attempts: 0,
      workerJobId: null,
      errorCode: null,
      errorLocal: null,
      finishedAt: null,
    });
    this.ledger.updateBatch(job.batchId, {
      status: 'queued',
      consecutiveFailures: 0,
      errorCode: null,
      errorLocal: null,
      finishedAt: null,
    });
    this.ledger.recordEvent({
      level: 'info',
      code: 'JOB_RETRY_QUEUED',
      state: this.state,
      batchId: job.batchId,
      jobId,
    });
    return { ok: true, jobId, batchId: job.batchId, status: 'pending' };
  }

  async restartService({ service, worker }) {
    if (service !== 'resident' && service !== 'worker') {
      throw new Only1GpuError(
        ERROR_CODES.CONFIG_INVALID,
        'service must be "resident" or "worker"',
        { retryable: false },
      );
    }
    return this._withLock(async () => {
      if (service === 'resident') {
        await this.processController.stop('resident', this.config.resident, { runPreStopHook: true });
        await sleep(50);
        await this.processController.start('resident', this.config.resident, { runPostStartHook: true });
        this.residentReady = true;
        this._lease = { kind: 'resident' };
        this._setState(BROKER_STATES.RESIDENT_READY, 'RESIDENT_RESTARTED');
        return { ok: true, service: 'resident', ready: true };
      }
      const { workerName, workerConfig } = this._getWorker(worker);
      await this.processController.stop(`worker:${workerName}`, workerConfig);
      await sleep(50);
      await this.processController.start(`worker:${workerName}`, workerConfig);
      return { ok: true, service: 'worker', type: workerConfig.type, ready: true };
    });
  }

  async getPublicStatus() {
    const gpu = await this.gpuProbe.sample();
    const activeBatch = this.activeBatchId ? this.ledger.getBatch(this.activeBatchId) : null;
    const activeWorker = this.activeWorkerName
      ? {
          type: this.config.workers[this.activeWorkerName]?.type ?? 'command',
          ready: this.activeWorkerReady,
        }
      : null;

    return redactStatus({
      state: this.state,
      gpu,
      resident: {
        ready: this.residentReady,
        managed: this.processController.isManaged('resident'),
      },
      activeWorker,
      activeBatch,
      lastErrorCode: this.lastErrorCode,
      uptimeMs: Date.now() - this.startedAtMs,
      updatedAt: new Date().toISOString(),
    });
  }

  async getLocalStatus() {
    const base = await this.getPublicStatus();
    const activeBatch = this.activeBatchId ? this.ledger.getBatchLocalSummary(this.activeBatchId) : null;
    return {
      ...base,
      residentName: this.config.resident.name,
      defaultWorker: this.config.defaultWorker,
      workers: Object.fromEntries(
        Object.entries(this.config.workers).map(([k, v]) => [k, { type: v.type }]),
      ),
      activeBatchLocal: activeBatch,
    };
  }

  getBatchLocalSummary(batchId) {
    return this.ledger.getBatchLocalSummary(batchId);
  }

  getRedactedEvents(limit = 50) {
    return this.ledger.listEvents(limit).map(redactEvent);
  }
}
