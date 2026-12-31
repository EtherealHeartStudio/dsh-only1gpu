import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acquireLock } from '../src/broker/lock.js';
import { loadConfig, normalizeConfig } from '../src/shared/config.js';
import { ERROR_CODES } from '../src/shared/errors.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function validBaseConfig() {
  return {
    dataDir: './state',
    resident: { name: 'llm', baseUrl: 'http://127.0.0.1:8080' },
    workers: {
      comfy: { type: 'comfyui', baseUrl: 'http://127.0.0.1:8188' },
    },
  };
}

test('normalizeConfig resolves relative paths and rejects invalid configs', () => {
  const dir = makeTmpDir('only1gpu-cfg-');
  try {
    const normalized = normalizeConfig(validBaseConfig(), { baseDir: dir });
    assert.equal(normalized.dataDir, path.join(dir, 'state'));
    assert.equal(normalized.defaultWorker, 'comfy');
    assert.equal(normalized.listen.host, '127.0.0.1');
    assert.equal(normalized.workers.comfy.healthUrl, 'http://127.0.0.1:8188/system_stats');

    assert.throws(
      () => normalizeConfig({ workers: { w: { type: 'comfyui', baseUrl: 'http://127.0.0.1:8188' } } }),
      (err) => err.code === ERROR_CODES.CONFIG_INVALID,
    );

    assert.throws(
      () => normalizeConfig({
        ...validBaseConfig(),
        listen: { host: '0.0.0.0', port: 17890 },
      }),
      (err) => err.code === ERROR_CODES.CONFIG_INVALID,
    );

    assert.throws(
      () => normalizeConfig({
        ...validBaseConfig(),
        workers: { bad: { type: 'unknown', baseUrl: 'http://127.0.0.1:9000' } },
      }),
      (err) => err.code === ERROR_CODES.CONFIG_INVALID,
    );

    assert.throws(
      () => normalizeConfig({
        ...validBaseConfig(),
        workers: { w: { type: 'comfyui', baseUrl: 'ftp://127.0.0.1:8188' } },
      }),
      (err) => err.code === ERROR_CODES.CONFIG_INVALID,
    );

    assert.throws(
      () => normalizeConfig({
        ...validBaseConfig(),
        gpu: { probe: 'invalid-probe' },
      }),
      (err) => err.code === ERROR_CODES.CONFIG_INVALID,
    );

    const cfgPath = path.join(dir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify(validBaseConfig()), 'utf8');
    const loaded = loadConfig(cfgPath);
    assert.equal(loaded.configPath, cfgPath);
    assert.equal(loaded.dataDir, path.join(dir, 'state'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('acquireLock rejects live holder and recovers stale dead-PID and corrupt locks', () => {
  const dir = makeTmpDir('only1gpu-lock-');
  const lockPath = path.join(dir, 'broker.lock');
  try {
    const lock1 = acquireLock(lockPath);
    assert.equal(fs.existsSync(lockPath), true);

    assert.throws(
      () => acquireLock(lockPath),
      (err) => err.code === ERROR_CODES.LOCK_HELD,
    );

    lock1.release();
    lock1.release(); // idempotent
    assert.equal(fs.existsSync(lockPath), false);

    // Dead PID lockfile should be recovered cleanly.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, startedAt: '2020-01-01T00:00:00Z' }), 'utf8');
    const lock2 = acquireLock(lockPath);
    const content2 = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.equal(content2.pid, process.pid);
    lock2.release();

    // Corrupt old lockfile should be recovered.
    fs.writeFileSync(lockPath, '{not-json', 'utf8');
    const past = new Date(Date.now() - 10000);
    fs.utimesSync(lockPath, past, past);
    const lock3 = acquireLock(lockPath, { staleEmptyGraceMs: 50 });
    assert.equal(fs.existsSync(lockPath), true);
    lock3.release();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
