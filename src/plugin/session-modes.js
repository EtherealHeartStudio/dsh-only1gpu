import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VALID_SESSION_MODES = Object.freeze(['off', 'monitor', 'local']);
const MODE_SET = new Set(VALID_SESSION_MODES);

export function normalizeSessionMode(value) {
  return typeof value === 'string' && MODE_SET.has(value) ? value : 'off';
}

function normalizePairId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function defaultSessionModesPath(dataDir = null) {
  if (dataDir) return path.join(path.resolve(dataDir), 'session-modes.json');
  return path.join(os.homedir(), '.dsh', 'only1gpu', 'session-modes.json');
}

/**
 * Durable per-session mode and 1-to-1 pairing store (`off` | `monitor` | `local`).
 * Uses atomic write-temp-and-rename so crashes cannot corrupt saved state.
 * Backward-compatible with v1 flat `{ [sessionId]: mode }` files.
 */
export class SessionModeStore {
  /**
   * @param {string} [filePath]
   */
  constructor(filePath) {
    this.filePath = path.resolve(filePath ?? defaultSessionModesPath());
    /** @type {Record<string, { mode: 'off' | 'monitor' | 'local', pairId: string | null }>} */
    this._entries = {};
    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;

      const next = {};
      if (parsed.version === 2 && parsed.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions)) {
        for (const [sessionId, raw] of Object.entries(parsed.sessions)) {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
          const mode = normalizeSessionMode(raw.mode);
          const pairId = normalizePairId(raw.pairId);
          if (mode !== 'off' || pairId !== null) {
            next[sessionId] = { mode, pairId };
          }
        }
      } else {
        // Legacy v1 map: { [sessionId]: mode }
        for (const [sessionId, rawMode] of Object.entries(parsed)) {
          const mode = normalizeSessionMode(rawMode);
          if (mode !== 'off') {
            next[sessionId] = { mode, pairId: null };
          }
        }
      }
      this._entries = next;
    } catch {
      this._entries = {};
    }
  }

  _save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    const payload = { version: 2, sessions: this._entries };
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  _pruneIfEmpty(sessionId) {
    const entry = this._entries[sessionId];
    if (entry && entry.mode === 'off' && entry.pairId === null) {
      delete this._entries[sessionId];
    }
  }

  /**
   * @param {string} sessionId
   * @returns {{ mode: 'off' | 'monitor' | 'local', pairId: string | null }}
   */
  getEntry(sessionId) {
    if (!sessionId) return { mode: 'off', pairId: null };
    const entry = this._entries[sessionId];
    if (!entry) return { mode: 'off', pairId: null };
    return { mode: normalizeSessionMode(entry.mode), pairId: normalizePairId(entry.pairId) };
  }

  /**
   * @param {string} sessionId
   * @returns {'off' | 'monitor' | 'local'}
   */
  get(sessionId) {
    return this.getEntry(sessionId).mode;
  }

  /**
   * @param {string} sessionId
   * @returns {string | null}
   */
  getPairId(sessionId) {
    return this.getEntry(sessionId).pairId;
  }

  /**
   * Update a session's mode while preserving its pairId so partners detect
   * `PAIR_TARGET_OFF` immediately and toggling back restores the pair.
   * @param {string} sessionId
   * @param {string} mode
   * @returns {'off' | 'monitor' | 'local'}
   */
  set(sessionId, mode) {
    if (!sessionId || typeof sessionId !== 'string') {
      throw new TypeError('sessionId is required');
    }
    const normalized = normalizeSessionMode(mode);
    if (normalized !== mode) {
      throw new RangeError(`Invalid session mode "${String(mode)}". Expected one of: off, monitor, local`);
    }
    const prev = this.getEntry(sessionId);
    this._entries[sessionId] = { mode: normalized, pairId: prev.pairId };
    this._pruneIfEmpty(sessionId);
    this._save();
    return normalized;
  }

  /**
   * Establish an exclusive, symmetric 1-to-1 pair between a `local` session and a `monitor` session.
   * @param {string} sessionId
   * @param {string} partnerSessionId
   */
  pair(sessionId, partnerSessionId) {
    const a = normalizePairId(sessionId);
    const b = normalizePairId(partnerSessionId);
    if (!a || !b) {
      return { ok: false, code: 'PAIR_INVALID_ID', error: '会话 ID 不能为空。' };
    }
    if (a === b) {
      return { ok: false, code: 'PAIR_SELF', error: '不能与当前会话自身配对，请填入对方会话 ID。' };
    }
    const entryA = this.getEntry(a);
    const entryB = this.getEntry(b);

    if (entryA.mode === 'off') {
      return { ok: false, code: 'PAIR_SELF_OFF', error: '请先在当前会话开启「云端监控」或「本地执行」后再配对。' };
    }
    if (entryB.mode === 'off') {
      return { ok: false, code: 'PAIR_TARGET_OFF', error: '对方会话未开启单卡模式（或已关闭），请先在对方会话切换为对应模式。' };
    }
    if (entryA.mode === entryB.mode) {
      return {
        ok: false,
        code: 'PAIR_MODE_CONFLICT',
        error: '两个会话的模式相同；必须一个为「云端监控」、一个为「本地执行」。',
      };
    }
    if (entryA.pairId && entryA.pairId !== b) {
      return { ok: false, code: 'PAIR_ALREADY_PAIRED', error: '当前会话已配对其他会话，请先解除配对。' };
    }
    if (entryB.pairId && entryB.pairId !== a) {
      return { ok: false, code: 'PAIR_TARGET_BUSY', error: '对方会话已配对其他会话，请先在对方会话解除配对。' };
    }

    this._entries[a] = { mode: entryA.mode, pairId: b };
    this._entries[b] = { mode: entryB.mode, pairId: a };
    this._save();
    return { ok: true, sessionId: a, partnerSessionId: b };
  }

  /**
   * Remove pairing for `sessionId` and clean up any symmetric back-pointer.
   * @param {string} sessionId
   */
  unpair(sessionId) {
    const a = normalizePairId(sessionId);
    if (!a) return { ok: false, code: 'PAIR_INVALID_ID', error: '会话 ID 不能为空。' };
    const entryA = this.getEntry(a);
    const partnerId = entryA.pairId;
    let changed = false;

    if (entryA.pairId !== null) {
      this._entries[a] = { mode: entryA.mode, pairId: null };
      this._pruneIfEmpty(a);
      changed = true;
    }

    let clearedPartnerId = null;
    if (partnerId) {
      const entryB = this.getEntry(partnerId);
      if (entryB.pairId === a) {
        this._entries[partnerId] = { mode: entryB.mode, pairId: null };
        this._pruneIfEmpty(partnerId);
        clearedPartnerId = partnerId;
        changed = true;
      }
    }

    if (changed) this._save();
    return { ok: true, sessionId: a, clearedPartnerId };
  }

  /** Backward-compatible map of `{ [sessionId]: mode }` excluding `off`. */
  list() {
    const out = {};
    for (const [id, entry] of Object.entries(this._entries)) {
      if (entry.mode !== 'off') out[id] = entry.mode;
    }
    return out;
  }

  listEntries() {
    const out = {};
    for (const [id, entry] of Object.entries(this._entries)) {
      out[id] = { mode: entry.mode, pairId: entry.pairId };
    }
    return out;
  }
}
