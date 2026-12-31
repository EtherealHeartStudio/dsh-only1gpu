window.__ModuleLoader__.load({
  id: 'dsh-only1gpu',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useRef } = React;

    const API = {
      state: '/api/only1gpu/state',
      sessionMode: '/api/only1gpu/session-mode',
      sessionPair: '/api/only1gpu/session-pair',
      createPair: '/api/only1gpu/create-pair',
      control: '/api/only1gpu/control',
      doctor: '/api/only1gpu/doctor',
      config: '/api/only1gpu/config',
      broker: '/api/only1gpu/broker',
    };

    const MODE_EVENT = 'only1gpu-state-change';
    const STYLE_ID = 'dsh-only1gpu-styles';
    const modeCache = new Map();

    const MODE_LABELS = {
      off: '关',
      monitor: '云端监控',
      local: '本地执行',
    };

    const STATE_LABELS = {
      IDLE: '空闲',
      RESIDENT_READY: '本地 LLM 就绪',
      SWITCHING_TO_WORKER: '正在切到任务引擎',
      RUNNING_BATCH: '批次运行中',
      SWITCHING_TO_RESIDENT: '正在恢复本地 LLM',
      RECOVERING: '恢复对账中',
      PAUSED: '已暂停（熔断/人工）',
      STOPPED: 'Broker 未启动',
      UNAUTHORIZED: '令牌不匹配',
      ERROR: 'Broker 异常',
    };

    const CSS = [
      '.o1g-menu-block{padding:6px 8px 8px;border-top:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));display:flex;flex-direction:column;gap:6px;color:var(--dsw-alias-label-primary,inherit);font-size:12px;line-height:18px}',
      '.o1g-menu-head{display:flex;align-items:center;justify-content:space-between;gap:6px}',
      '.o1g-menu-title-wrap{display:inline-flex;align-items:center;gap:4px;font-weight:500;font-size:12px}',
      '.o1g-info-btn{border:0;background:transparent;color:var(--dsw-alias-label-secondary,#888);cursor:pointer;padding:0 2px;font-size:11px;line-height:14px;border-radius:4px}',
      '.o1g-info-btn:hover{color:var(--dsw-alias-label-primary,inherit)}',
      '.o1g-pane-link{border:0;background:transparent;color:var(--dsw-alias-label-secondary,#888);cursor:pointer;padding:2px 4px;font-size:11px;border-radius:5px;display:inline-flex;align-items:center;gap:2px}',
      '.o1g-pane-link:hover{background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,inherit)}',
      '.o1g-pane-link:disabled{opacity:.5;cursor:not-allowed}',
      '.o1g-info-tip{font-size:11px;line-height:15px;color:var(--dsw-alias-label-secondary,#888);background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08));border-radius:6px;padding:5px 7px}',
      '.o1g-seg{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:2px;padding:2px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.12))}',
      '.o1g-seg-btn{border:0;background:transparent;color:var(--dsw-alias-label-secondary,#888);font-size:11px;line-height:18px;padding:4px 2px;border-radius:6px;cursor:pointer;white-space:nowrap;font-weight:500;transition:background .12s,color .12s}',
      '.o1g-seg-btn:hover:not(:disabled){color:var(--dsw-alias-label-primary,inherit)}',
      '.o1g-seg-btn:disabled{opacity:.5;cursor:not-allowed}',
      '.o1g-seg-btn[aria-checked="true"]{background:var(--dsw-alias-bg-overlay,#fff);color:var(--dsw-alias-label-primary,inherit);box-shadow:0 1px 2px rgba(0,0,0,.12)}',
      '.o1g-seg-btn[data-mode="monitor"][aria-checked="true"]{color:var(--dsw-alias-state-business-primary,#2563eb)}',
      '.o1g-seg-btn[data-mode="local"][aria-checked="true"]{color:var(--dsw-alias-state-success-primary,#16a34a)}',
      '.o1g-warn-box{border-radius:7px;padding:6px 8px;font-size:11px;line-height:15px;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 14%,transparent);border:.5px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 35%,transparent);color:var(--dsw-alias-label-primary,inherit);display:flex;flex-direction:column;gap:5px}',
      '.o1g-warn-actions{display:flex;gap:4px;flex-wrap:wrap}',
      '.o1g-btn{border:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3));background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.06));color:var(--dsw-alias-label-primary,inherit);border-radius:6px;padding:3px 7px;font-size:11px;line-height:16px;cursor:pointer;white-space:nowrap}',
      '.o1g-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.16))}',
      '.o1g-btn:disabled{opacity:.5;cursor:not-allowed}',
      '.o1g-btn-primary{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary,#1f2937));border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff)}',
      '.o1g-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-button-primary-fill,#374151))}',
      '.o1g-btn-danger{color:var(--dsw-alias-state-error-primary,#dc2626);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 40%,transparent)}',
      '.o1g-btn-danger-solid{background:var(--dsw-alias-state-error-primary,#dc2626);border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff)}',
      '.o1g-pane{padding:8px;display:flex;flex-direction:column;gap:8px;color:var(--dsw-alias-label-primary,inherit);font-size:12px;line-height:17px;max-height:420px;overflow-y:auto}',
      '.o1g-card{border:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));border-radius:8px;padding:7px 8px;background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.05));display:flex;flex-direction:column;gap:5px}',
      '.o1g-kv{display:flex;justify-content:space-between;align-items:center;gap:6px;font-size:11px}',
      '.o1g-muted{color:var(--dsw-alias-label-secondary,#888)}',
      '.o1g-dot{width:6px;height:6px;border-radius:50%;display:inline-block;flex:none}',
      '.o1g-dot-ok{background:var(--dsw-alias-state-success-primary,#16a34a)}',
      '.o1g-dot-info{background:var(--dsw-alias-state-business-primary,#2563eb)}',
      '.o1g-dot-warn{background:var(--dsw-alias-state-warn-primary,#d97706)}',
      '.o1g-dot-err{background:var(--dsw-alias-state-error-primary,#dc2626)}',
      '.o1g-dot-idle{background:var(--dsw-alias-state-idle-primary,#94a3b8)}',
      '.o1g-bar{height:5px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.16));overflow:hidden}',
      '.o1g-bar-fill{height:100%;border-radius:999px;background:var(--dsw-alias-state-business-primary,#2563eb);transition:width .2s}',
      '.o1g-bar-fill-ok{background:var(--dsw-alias-state-success-primary,#16a34a)}',
      '.o1g-grid2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px}',
      '.o1g-events{display:flex;flex-direction:column;gap:3px;max-height:115px;overflow-y:auto;font-size:10px;line-height:14px}',
      '.o1g-event{display:flex;justify-content:space-between;gap:6px;padding:2px 4px;border-radius:4px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08))}',
      '.o1g-event-code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.o1g-badge{display:inline-flex;align-items:center;gap:4px;font-size:11px;line-height:16px;padding:2px 7px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.06));color:var(--dsw-alias-label-primary,inherit);white-space:nowrap}',
      '.o1g-badge-monitor{color:var(--dsw-alias-state-business-primary,#2563eb);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 35%,transparent)}',
      '.o1g-badge-local{color:var(--dsw-alias-state-success-primary,#16a34a);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 35%,transparent)}',
      '.o1g-cfg{border:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));border-radius:10px;padding:12px 14px;background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.04));display:flex;flex-direction:column;gap:10px;color:var(--dsw-alias-label-primary,inherit);font-size:12px;line-height:18px}',
      '.o1g-cfg-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.o1g-cfg-field{display:flex;flex-direction:column;gap:3px}',
      '.o1g-cfg-label{font-size:12px;font-weight:500;color:var(--dsw-alias-label-primary,inherit)}',
      '.o1g-cfg-input{box-sizing:border-box;width:100%;padding:6px 8px;border-radius:6px;border:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3));background:var(--dsw-alias-bg-base,transparent);color:var(--dsw-alias-label-primary,inherit);font-size:12px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}',
      '.o1g-cfg-input:focus{outline:none;border-color:var(--dsw-alias-state-business-primary,#2563eb)}',
      '.o1g-switch-row{display:flex;align-items:center;justify-content:space-between;gap:12px}',
      '.o1g-switch{position:relative;width:34px;height:18px;border-radius:999px;border:0;background:var(--dsw-alias-state-idle-primary,#94a3b8);cursor:pointer;padding:0;flex:none;transition:background .15s}',
      '.o1g-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary,#2563eb)}',
      '.o1g-switch:disabled{opacity:.5;cursor:not-allowed}',
      '.o1g-switch-thumb{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-label-primary-foreground,#fff);transition:transform .15s}',
      '.o1g-switch[aria-checked="false"] .o1g-switch-thumb{background:var(--dsw-alias-switch-thumb,#fff)}',
      '.o1g-switch[aria-checked="true"] .o1g-switch-thumb{transform:translateX(16px)}',
      '.o1g-err{color:var(--dsw-alias-state-error-primary,#dc2626);font-size:11px;line-height:15px}',
      '.o1g-ok{color:var(--dsw-alias-state-success-primary,#16a34a);font-size:11px;line-height:15px}',
      '.o1g-doc-list{display:flex;flex-direction:column;gap:2px;font-size:11px;line-height:15px}',
      '.o1g-id-row{display:flex;align-items:center;gap:4px;min-width:0}',
      '.o1g-id-code{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:10px;padding:2px 5px;border-radius:4px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.12))}',
      '.o1g-pair-input{box-sizing:border-box;flex:1;min-width:0;padding:3px 6px;border-radius:5px;border:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3));background:var(--dsw-alias-bg-base,transparent);color:var(--dsw-alias-label-primary,inherit);font-size:10px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}',
      '.o1g-pair-input:focus{outline:none;border-color:var(--dsw-alias-state-business-primary,#2563eb)}',
      '.o1g-badge-warn{color:var(--dsw-alias-state-warn-primary,#d97706);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 40%,transparent)}',
      '.o1g-badge-err{color:var(--dsw-alias-state-error-primary,#dc2626);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 40%,transparent)}',
    ].join('\n');

    function mountStyles() {
      if (typeof document === 'undefined') return () => {};
      let el = document.getElementById(STYLE_ID);
      if (!el) {
        el = document.createElement('style');
        el.id = STYLE_ID;
        document.head.appendChild(el);
      }
      el.textContent = CSS;
      return () => {
        const current = document.getElementById(STYLE_ID);
        if (current) current.remove();
      };
    }

    async function apiGet(url) {
      const res = await fetch(url, { method: 'GET', headers: { accept: 'application/json' } });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      return data;
    }

    async function apiPost(url, body) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body || {}),
      });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, data };
    }

    function publishMode(sessionId, mode) {
      if (sessionId) modeCache.set(sessionId, mode);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(MODE_EVENT, { detail: { sessionId, mode, refresh: true } }));
      }
    }

    function publishPairChange(sessionIds) {
      if (typeof window === 'undefined') return;
      for (const id of sessionIds) {
        if (!id) continue;
        window.dispatchEvent(new CustomEvent(MODE_EVENT, { detail: { sessionId: id, refresh: true } }));
      }
    }

    function useOnly1GpuState(sessionId, { pollMs = 0 } = {}) {
      const [snapshot, setSnapshot] = useState(null);
      const [mode, setMode] = useState(() => (sessionId ? (modeCache.get(sessionId) || 'off') : 'off'));
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState(null);

      const refresh = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
          const qs = sessionId ? ('?sessionId=' + encodeURIComponent(sessionId)) : '';
          const data = await apiGet(API.state + qs);
          setSnapshot(data);
          if (data && data.session && sessionId) {
            const nextMode = data.session.mode || 'off';
            setMode(nextMode);
            modeCache.set(sessionId, nextMode);
          }
          return data;
        } catch (err) {
          setError(err && err.message ? err.message : String(err));
          return null;
        } finally {
          setLoading(false);
        }
      }, [sessionId]);

      useEffect(() => {
        void refresh();
        if (!pollMs) return undefined;
        const id = setInterval(() => { void refresh(); }, pollMs);
        return () => clearInterval(id);
      }, [refresh, pollMs]);

      useEffect(() => {
        if (typeof window === 'undefined' || !sessionId) return undefined;
        const onEvent = (ev) => {
          const detail = ev && ev.detail;
          if (detail && detail.sessionId === sessionId) {
            if (detail.mode) setMode(detail.mode);
            if (detail.refresh) void refresh();
          }
        };
        window.addEventListener(MODE_EVENT, onEvent);
        return () => window.removeEventListener(MODE_EVENT, onEvent);
      }, [sessionId, refresh]);

      return { snapshot, mode, setMode, loading, error, refresh };
    }

    const ACTION_LABELS = {
      pause: '暂停批次',
      resume: '恢复批次',
      retry: '重试任务',
      restart: '重启服务',
      cancel: '取消批次',
      wake_local: '唤醒本地会话',
    };

    function resolveEffectiveSelection(modelSel, snapshot) {
      if (modelSel && modelSel.next && (modelSel.next.provider || modelSel.next.model)) {
        return modelSel.next;
      }
      if (modelSel && modelSel.lastUsed && (modelSel.lastUsed.provider || modelSel.lastUsed.model)) {
        return modelSel.lastUsed;
      }
      if (snapshot && snapshot.defaultModel && (snapshot.defaultModel.provider || snapshot.defaultModel.model)) {
        return snapshot.defaultModel;
      }
      return null;
    }

    function classifyModelRoute(selection) {
      if (!selection) return 'unknown';
      const provider = String(selection.provider || '');
      const model = String(selection.model || '');
      if (!provider && !model) return 'unknown';
      const combined = (provider + '/' + model).toLowerCase();
      if (/(local[-_]|strata|ollama|lmstudio|llamacpp|vllm|127\.0\.0\.1|localhost)/.test(combined)) {
        return 'local';
      }
      return 'cloud';
    }

    function formatModelRoute(selection) {
      if (!selection) return '未检测到';
      const provider = String(selection.provider || '');
      const model = String(selection.model || '');
      if (provider && model) return provider + '/' + model;
      return model || provider || '未检测到';
    }

    function getModeMismatchMessage(targetMode, selection) {
      const kind = classifyModelRoute(selection);
      const label = formatModelRoute(selection);
      if (targetMode === 'monitor' && kind !== 'cloud') {
        if (kind === 'local') {
          return '当前会话选择的是本地模型（' + label + '），不是云端模型。单卡跑批期间本地 LLM 会被停机，监控会话将无法响应；建议改选云端模型后再开启。';
        }
        return '未检测到当前会话的模型，无法确认是否为云端模型。云端监控建议选择云端模型。';
      }
      if (targetMode === 'local' && kind !== 'local') {
        if (kind === 'cloud') {
          return '当前会话选择的是云端模型（' + label + '），不是本地模型。切到本地执行可能使创作内容发往云端；建议改选本地模型后再开启。';
        }
        return '未检测到当前会话的模型，无法确认是否为本地模型。本地执行建议选择本地模型。';
      }
      return null;
    }

    function formatGiB(mib) {
      if (typeof mib !== 'number' || !Number.isFinite(mib)) return '-';
      return (mib / 1024).toFixed(1);
    }

    function dotClassForBroker(broker) {
      if (!broker) return 'o1g-dot o1g-dot-idle';
      if (!broker.configured) return 'o1g-dot o1g-dot-idle';
      if (!broker.valid) return 'o1g-dot o1g-dot-err';
      if (!broker.running) return 'o1g-dot o1g-dot-warn';
      if (broker.state === 'RESIDENT_READY') return 'o1g-dot o1g-dot-ok';
      if (broker.state === 'PAUSED') return 'o1g-dot o1g-dot-warn';
      if (broker.state === 'RUNNING_BATCH' || broker.state === 'SWITCHING_TO_WORKER' || broker.state === 'SWITCHING_TO_RESIDENT') {
        return 'o1g-dot o1g-dot-info';
      }
      if (broker.state === 'RECOVERING') return 'o1g-dot o1g-dot-warn';
      if (broker.state === 'ERROR' || broker.state === 'UNAUTHORIZED') return 'o1g-dot o1g-dot-err';
      return 'o1g-dot o1g-dot-ok';
    }

    function dotClassForPair(pair) {
      if (!pair || pair.status === 'off') return 'o1g-dot o1g-dot-idle';
      if (pair.status === 'paired_online') return 'o1g-dot o1g-dot-ok';
      if (pair.status === 'paired_offline' || pair.status === 'unpaired') return 'o1g-dot o1g-dot-warn';
      return 'o1g-dot o1g-dot-err';
    }

    function pairStatusLabel(pair) {
      if (!pair || pair.status === 'off') return '未启用';
      if (pair.status === 'paired_online') {
        return '已配对在线（' + (MODE_LABELS[pair.partnerMode] || pair.partnerMode || '对方') + '）';
      }
      if (pair.status === 'paired_offline') return '对方离线';
      if (pair.status === 'pair_broken') return '配对异常';
      return '未配对';
    }

    function shortSessionId(id) {
      if (!id || typeof id !== 'string') return '';
      if (id.length <= 18) return id;
      return id.slice(0, 8) + '…' + id.slice(-6);
    }

    function formatEventTime(ts) {
      if (!ts) return '';
      try {
        const d = new Date(ts);
        const hh = String(d.getHours()).padStart(2, '0');
        const mm = String(d.getMinutes()).padStart(2, '0');
        const ss = String(d.getSeconds()).padStart(2, '0');
        return hh + ':' + mm + ':' + ss;
      } catch {
        return '';
      }
    }

    function formatEventMeta(meta) {
      if (!meta || typeof meta !== 'object') return '';
      const parts = [];
      if (typeof meta.attempt === 'number') parts.push('#' + meta.attempt);
      if (typeof meta.succeededJobs === 'number') parts.push('✓' + meta.succeededJobs);
      if (typeof meta.failedJobs === 'number' && meta.failedJobs > 0) parts.push('✗' + meta.failedJobs);
      if (typeof meta.freeMiB === 'number') parts.push(formatGiB(meta.freeMiB) + 'G');
      if (typeof meta.durationMs === 'number') parts.push((meta.durationMs / 1000).toFixed(1) + 's');
      return parts.join(' ');
    }

    /**
     * Layout A: inline 3-way segmented switch in the model menu root,
     * plus a link button opening the 240px detail control pane.
     */
    function Only1GpuModelOptions(props) {
      const { sessionId, locked, openPane, reportFailure, useProjection } = props;
      const { snapshot, mode, setMode, refresh } = useOnly1GpuState(sessionId);
      const [pending, setPending] = useState(false);
      const [showInfo, setShowInfo] = useState(false);
      const [pendingConfirm, setPendingConfirm] = useState(null);
      const modelSel = typeof useProjection === 'function' ? useProjection('modelSelection') : undefined;
      const effectiveModel = resolveEffectiveSelection(modelSel, snapshot);
      const peers = snapshot && snapshot.peers ? snapshot.peers : null;

      const commitMode = useCallback(async (nextMode) => {
        if (!sessionId) return;
        setPending(true);
        setPendingConfirm(null);
        try {
          const res = await apiPost(API.sessionMode, { sessionId, mode: nextMode });
          if (!res.ok) {
            const msg = (res.data && res.data.error) || ('HTTP ' + res.status);
            if (typeof reportFailure === 'function') reportFailure('切换单卡模式失败：' + msg);
            return;
          }
          setMode(nextMode);
          publishMode(sessionId, nextMode);
        } catch (err) {
          if (typeof reportFailure === 'function') {
            reportFailure('切换单卡模式失败：' + (err && err.message ? err.message : String(err)));
          }
        } finally {
          setPending(false);
        }
      }, [sessionId, setMode, reportFailure]);

      const onPick = (targetMode) => {
        if (pending || locked || targetMode === mode) return;
        const warnMsg = getModeMismatchMessage(targetMode, effectiveModel);
        if (warnMsg) {
          setPendingConfirm({ targetMode, message: warnMsg });
          return;
        }
        setPendingConfirm(null);
        void commitMode(targetMode);
      };

      const disabled = Boolean(pending || locked || !sessionId);
      const pair = snapshot && snapshot.pair ? snapshot.pair : null;
      const showPairLine = (mode === 'monitor' || mode === 'local');
      const pairLineText = !pair
        ? (peers ? ('本地 ' + peers.localSessions + ' · 监控 ' + peers.monitorSessions) : '读取配对状态…')
        : (pair.status === 'paired_online'
          ? ('已配对在线 · ' + shortSessionId(pair.partnerSessionId))
          : (pair.status === 'paired_offline'
            ? '配对会话离线（点 状态/控制 查看）'
            : (pair.status === 'pair_broken'
              ? '配对失败（点 状态/控制 修复）'
              : '未配对（点 状态/控制 输入对方 ID）')));

      return h('div', { className: 'o1g-menu-block' },
        h('div', { className: 'o1g-menu-head' },
          h('span', { className: 'o1g-menu-title-wrap' },
            h('span', null, '单卡模式'),
            h('button', {
              type: 'button',
              className: 'o1g-info-btn',
              'aria-label': '说明',
              title: '关：普通会话；云端监控：仅脱敏状态与控制（建议配云端模型）；本地执行：挂载批量提交与取消（建议配本地模型）',
              onClick: (e) => { e.stopPropagation(); setShowInfo((v) => !v); },
            }, 'ⓘ'),
          ),
          h('button', {
            type: 'button',
            role: 'menuitem',
            className: 'o1g-pane-link',
            'data-model-menu-pane': 'only1gpu',
            disabled: Boolean(locked),
            onClick: () => openPane({ key: 'only1gpu', title: '单卡调度' }),
          }, '状态/控制 ›'),
        ),
        showInfo && h('div', { className: 'o1g-info-tip' },
          '仅作用于当前会话。关：恢复原工具；云端监控：硬屏蔽文件/命令，仅留脱敏状态、控制与固定唤醒（建议用云端模型）；本地执行：挂载阻塞式批量工具（建议用本地模型）。监控与本地按会话 ID 1 对 1 配对，不互通对话内容。',
        ),
        h('div', { className: 'o1g-seg', role: 'radiogroup', 'aria-label': '单卡模式' },
          ['off', 'monitor', 'local'].map((m) =>
            h('button', {
              key: m,
              type: 'button',
              role: 'menuitemradio',
              'aria-checked': mode === m,
              'data-mode': m,
              disabled,
              className: 'o1g-seg-btn',
              onClick: () => onPick(m),
            }, MODE_LABELS[m]),
          ),
        ),
        showPairLine && h('div', {
          className: pair && pair.status === 'pair_broken' ? 'o1g-err' : 'o1g-muted',
          style: { fontSize: '10px', lineHeight: '14px', display: 'flex', alignItems: 'center', gap: '4px' },
        },
          h('span', { className: dotClassForPair(pair) }),
          h('span', null, pairLineText),
        ),
        pendingConfirm && h('div', { className: 'o1g-warn-box' },
          h('span', null, pendingConfirm.message),
          h('div', { className: 'o1g-warn-actions' },
            h('button', {
              type: 'button',
              className: 'o1g-btn o1g-btn-primary',
              disabled: pending,
              onClick: () => { void commitMode(pendingConfirm.targetMode); },
            }, '仍开启' + MODE_LABELS[pendingConfirm.targetMode]),
            h('button', {
              type: 'button',
              className: 'o1g-btn',
              onClick: () => setPendingConfirm(null),
            }, '取消'),
          ),
        ),
      );
    }

    /**
     * 240px detail control pane inside the model menu (`conversation.input.model.pane`).
     * Replaces every `/only1gpu ...` slash command with clickable UI.
     */
    function Only1GpuControlPane(props) {
      const { sessionId, reportFailure, useProjection } = props;
      const { snapshot, mode, loading, error, refresh } = useOnly1GpuState(sessionId, { pollMs: 4000 });
      const [busyAction, setBusyAction] = useState(null);
      const [notice, setNotice] = useState(null);
      const [confirmCancel, setConfirmCancel] = useState(false);
      const [confirmStopBroker, setConfirmStopBroker] = useState(false);
      const [doctor, setDoctor] = useState(null);
      const [pairInput, setPairInput] = useState('');
      const [pairNotice, setPairNotice] = useState(null);
      const [copiedId, setCopiedId] = useState(false);
      const paneRef = useRef(null);
      const modelSel = typeof useProjection === 'function' ? useProjection('modelSelection') : undefined;
      const effectiveModel = resolveEffectiveSelection(modelSel, snapshot);
      const modeMismatch = (mode === 'monitor' || mode === 'local')
        ? getModeMismatchMessage(mode, effectiveModel)
        : null;

      useEffect(() => {
        if (paneRef.current) paneRef.current.focus();
      }, []);

      const broker = snapshot ? snapshot.broker : null;
      const cfg = snapshot ? snapshot.config : null;
      const pair = snapshot && snapshot.pair ? snapshot.pair : null;
      const canCreatePair = Boolean(snapshot && snapshot.canCreatePair);
      const peers = snapshot && snapshot.peers ? snapshot.peers : { localSessions: 0, monitorSessions: 0 };
      const pub = broker && broker.status ? broker.status : null;
      const batch = pub ? pub.activeBatch : null;
      const events = snapshot && Array.isArray(snapshot.events) ? snapshot.events.slice(0, 8) : [];

      const copySessionId = async () => {
        if (!sessionId) return;
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(sessionId);
          } else if (typeof document !== 'undefined' && document.createElement && document.body) {
            const ta = document.createElement('textarea');
            ta.value = sessionId;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand && document.execCommand('copy');
            ta.remove();
            if (!ok) throw new Error('execCommand copy failed');
          } else {
            throw new Error('clipboard unavailable');
          }
          setCopiedId(true);
          setTimeout(() => setCopiedId(false), 1500);
        } catch {
          setPairNotice({ tone: 'err', text: '复制失败，请手动选中复制。' });
        }
      };

      const runPairAction = async (action, targetId) => {
        if (!sessionId) return;
        setBusyAction('pair:' + action);
        setPairNotice(null);
        try {
          const prevPartnerId = pair && pair.partnerSessionId ? pair.partnerSessionId : null;
          const payload = action === 'unpair'
            ? { sessionId, action: 'unpair' }
            : { sessionId, action: 'pair', partnerSessionId: String(targetId || '').trim() };
          const res = await apiPost(API.sessionPair, payload);
          if (!res.ok || (res.data && res.data.ok === false)) {
            setPairNotice({
              tone: 'err',
              text: (res.data && res.data.error) || ('配对失败（HTTP ' + res.status + '）'),
            });
            void refresh();
          } else {
            if (action === 'pair') setPairInput('');
            setPairNotice({
              tone: 'ok',
              text: action === 'pair' ? '配对成功' : '已解除配对',
            });
            publishPairChange([
              sessionId,
              action === 'pair' ? String(targetId || '').trim() : (res.data && res.data.clearedPartnerId) || prevPartnerId,
            ]);
          }
        } catch (err) {
          setPairNotice({ tone: 'err', text: err && err.message ? err.message : String(err) });
        } finally {
          setBusyAction(null);
        }
      };

      const runCreatePair = async () => {
        if (!sessionId) return;
        setBusyAction('pair:create');
        setPairNotice(null);
        try {
          const res = await apiPost(API.createPair, { sessionId });
          if (!res.ok || (res.data && res.data.ok === false)) {
            setPairNotice({
              tone: 'err',
              text: (res.data && res.data.error) || ('创建双会话失败（HTTP ' + res.status + '）'),
            });
          } else {
            const d = res.data || {};
            setPairNotice({
              tone: 'ok',
              text: '已新建并配对：「' + (d.localTitle || '单卡本地执行') + '」↔「' + (d.monitorTitle || '单卡云端监控') + '」，请在左侧栏打开使用。',
            });
            publishPairChange([sessionId, d.localSessionId, d.monitorSessionId]);
          }
        } catch (err) {
          setPairNotice({ tone: 'err', text: err && err.message ? err.message : String(err) });
        } finally {
          setBusyAction(null);
        }
      };

      const runControl = async (action, extra) => {
        setBusyAction(action);
        setNotice(null);
        setConfirmCancel(false);
        try {
          const res = await apiPost(API.control, { action, sessionId, ...(extra || {}) });
          if (!res.ok || (res.data && res.data.ok === false)) {
            const msg = (res.data && res.data.error) || ('HTTP ' + res.status);
            setNotice({ tone: 'err', text: msg });
            if (typeof reportFailure === 'function') reportFailure(msg);
          } else if (action === 'wake_local') {
            const r = res.data && res.data.result;
            if (r && r.woken > 0) {
              setNotice({ tone: 'ok', text: '已唤醒配对的本地执行会话' });
            } else {
              setNotice({ tone: 'err', text: (r && r.message) || '配对的本地执行会话不在线或尚未配对' });
            }
          } else {
            setNotice({ tone: 'ok', text: '已执行：' + (ACTION_LABELS[action] || action) });
          }
          void refresh();
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          setNotice({ tone: 'err', text: msg });
        } finally {
          setBusyAction(null);
        }
      };

      const runBrokerAction = async (action, force) => {
        setBusyAction('broker:' + action);
        setNotice(null);
        setConfirmStopBroker(false);
        try {
          const res = await apiPost(API.broker, { action, force: Boolean(force) });
          if (res.data && res.data.busy && !force) {
            setConfirmStopBroker(true);
            setNotice({ tone: 'err', text: res.data.message });
          } else if (!res.ok || (res.data && res.data.ok === false)) {
            setNotice({ tone: 'err', text: (res.data && (res.data.error || res.data.message)) || ('HTTP ' + res.status) });
          } else {
            setNotice({ tone: 'ok', text: action === 'start' ? 'Broker 已启动' : 'Broker 已停止' });
          }
          void refresh();
        } catch (err) {
          setNotice({ tone: 'err', text: err && err.message ? err.message : String(err) });
        } finally {
          setBusyAction(null);
        }
      };

      const runDoctorCheck = async () => {
        setBusyAction('doctor');
        setNotice(null);
        try {
          const res = await apiPost(API.doctor, {});
          setDoctor(res.data || null);
        } catch (err) {
          setNotice({ tone: 'err', text: err && err.message ? err.message : String(err) });
        } finally {
          setBusyAction(null);
        }
      };

      const usedMiB = pub && pub.gpu && typeof pub.gpu.usedMiB === 'number' ? pub.gpu.usedMiB : null;
      const totalMiB = pub && pub.gpu && typeof pub.gpu.totalMiB === 'number' ? pub.gpu.totalMiB : null;
      const freeMiB = pub && pub.gpu && typeof pub.gpu.freeMiB === 'number' ? pub.gpu.freeMiB : null;
      const vramPct = usedMiB !== null && totalMiB ? Math.min(100, Math.round((usedMiB / totalMiB) * 100)) : 0;
      const batchPct = batch && typeof batch.progressRatio === 'number' ? Math.round(batch.progressRatio * 100) : 0;

      const stateText = broker ? (STATE_LABELS[broker.state] || broker.state) : '加载中…';
      const activeBatchId = batch ? batch.id : undefined;

      return h('div', { ref: paneRef, tabIndex: -1, className: 'o1g-pane' },
        modeMismatch && h('div', { className: 'o1g-warn-box' },
          h('span', null, modeMismatch),
        ),
        h('div', { className: 'o1g-card' },
          h('div', { className: 'o1g-kv' },
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', fontWeight: 500 } },
              h('span', { className: dotClassForBroker(broker) }),
              h('span', null, stateText),
            ),
            h('button', {
              type: 'button',
              className: 'o1g-btn',
              disabled: loading || Boolean(busyAction),
              onClick: () => { void refresh(); },
            }, loading ? '…' : '刷新'),
          ),
          h('div', { className: 'o1g-kv o1g-muted' },
            h('span', null, '全局在线'),
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
              h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '3px' } },
                h('span', { className: peers.localSessions > 0 ? 'o1g-dot o1g-dot-ok' : 'o1g-dot o1g-dot-idle' }),
                h('span', null, '本地 ' + peers.localSessions),
              ),
              h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '3px' } },
                h('span', { className: peers.monitorSessions > 0 ? 'o1g-dot o1g-dot-info' : 'o1g-dot o1g-dot-idle' }),
                h('span', null, '监控 ' + peers.monitorSessions),
              ),
            ),
          ),
          cfg && !cfg.configured && h('div', { className: 'o1g-muted', style: { fontSize: '11px' } },
            '尚未配置 Broker。请打开「插件 → Only1GPU 单卡调度」填写 configPath。',
          ),
          broker && broker.configError && h('div', { className: 'o1g-err' }, broker.configError),
          totalMiB !== null && h('div', null,
            h('div', { className: 'o1g-kv o1g-muted' },
              h('span', null, '显存'),
              h('span', null, formatGiB(usedMiB) + ' / ' + formatGiB(totalMiB) + ' GB (剩 ' + formatGiB(freeMiB) + ')'),
            ),
            h('div', { className: 'o1g-bar', style: { marginTop: '3px' } },
              h('div', { className: 'o1g-bar-fill o1g-bar-fill-ok', style: { width: vramPct + '%' } }),
            ),
          ),
          batch && h('div', null,
            h('div', { className: 'o1g-kv' },
              h('span', { className: 'o1g-muted' }, '当前批次'),
              h('span', null, batchPct + '% · ✓' + batch.succeededJobs + ' ✗' + batch.failedJobs + ' 待' + batch.pendingJobs),
            ),
            h('div', { className: 'o1g-bar', style: { marginTop: '3px' } },
              h('div', { className: 'o1g-bar-fill', style: { width: batchPct + '%' } }),
            ),
          ),
        ),

        (mode === 'monitor' || mode === 'local') && h('div', { className: 'o1g-card' },
          h('div', { className: 'o1g-kv' },
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', fontWeight: 500 } },
              h('span', { className: dotClassForPair(pair) }),
              h('span', null, '1 对 1 配对 · ' + pairStatusLabel(pair)),
            ),
          ),
          sessionId && h('div', { className: 'o1g-id-row' },
            h('span', { className: 'o1g-muted', style: { fontSize: '10px', flex: 'none' } }, '本会话'),
            h('span', { className: 'o1g-id-code', title: sessionId }, shortSessionId(sessionId)),
            h('button', {
              type: 'button',
              className: 'o1g-btn',
              style: { padding: '1px 5px', fontSize: '10px' },
              onClick: () => { void copySessionId(); },
            }, copiedId ? '已复制' : '复制'),
          ),
          pair && pair.partnerSessionId && h('div', { className: 'o1g-id-row' },
            h('span', { className: 'o1g-muted', style: { fontSize: '10px', flex: 'none' } }, '对方'),
            h('span', { className: 'o1g-id-code', title: pair.partnerSessionId }, shortSessionId(pair.partnerSessionId)),
            h('button', {
              type: 'button',
              className: 'o1g-btn o1g-btn-danger',
              style: { padding: '1px 5px', fontSize: '10px' },
              disabled: Boolean(busyAction),
              onClick: () => { void runPairAction('unpair'); },
            }, '解除'),
          ),
          (!pair || !pair.partnerSessionId || pair.status === 'pair_broken') && h('div', { className: 'o1g-id-row' },
            h('input', {
              type: 'text',
              className: 'o1g-pair-input',
              placeholder: '粘贴对方会话 ID',
              value: pairInput,
              disabled: Boolean(busyAction),
              onChange: (e) => setPairInput(e.target.value),
            }),
            h('button', {
              type: 'button',
              className: 'o1g-btn o1g-btn-primary',
              style: { padding: '2px 6px', fontSize: '10px' },
              disabled: Boolean(busyAction) || !pairInput.trim(),
              onClick: () => { void runPairAction('pair', pairInput); },
            }, '配对'),
          ),
          pair && pair.message && h('div', {
            className: pair.status === 'pair_broken' ? 'o1g-err' : 'o1g-muted',
            style: { fontSize: '10px', lineHeight: '14px' },
          }, pair.message),
          canCreatePair && h('button', {
            type: 'button',
            className: 'o1g-btn o1g-btn-primary',
            style: { width: '100%', textAlign: 'center' },
            disabled: Boolean(busyAction),
            onClick: () => { void runCreatePair(); },
          }, busyAction === 'pair:create' ? '正在创建双会话…' : '同项目一键创建并配对双会话'),
          pairNotice && h('div', {
            className: pairNotice.tone === 'err' ? 'o1g-err' : 'o1g-ok',
            style: { fontSize: '10px' },
          }, pairNotice.text),
        ),

        mode === 'off' && canCreatePair && h('div', { className: 'o1g-card' },
          h('div', { className: 'o1g-muted', style: { fontSize: '11px', lineHeight: '15px' } },
            '可直接在本项目内新建一对「单卡本地执行 + 单卡云端监控」会话并自动 1 对 1 配对（不影响全局默认模型）。',
          ),
          h('button', {
            type: 'button',
            className: 'o1g-btn o1g-btn-primary',
            style: { width: '100%', textAlign: 'center' },
            disabled: Boolean(busyAction),
            onClick: () => { void runCreatePair(); },
          }, busyAction === 'pair:create' ? '正在创建双会话…' : '同项目一键创建并配对双会话'),
          pairNotice && h('div', {
            className: pairNotice.tone === 'err' ? 'o1g-err' : 'o1g-ok',
            style: { fontSize: '10px' },
          }, pairNotice.text),
        ),

        h('div', { className: 'o1g-grid2' },
          h('button', {
            type: 'button',
            className: 'o1g-btn',
            disabled: !broker || !broker.running || Boolean(busyAction),
            onClick: () => { void runControl('pause', activeBatchId ? { batchId: activeBatchId } : {}); },
          }, '暂停批次'),
          h('button', {
            type: 'button',
            className: 'o1g-btn',
            disabled: !broker || !broker.running || Boolean(busyAction),
            onClick: () => { void runControl('resume', activeBatchId ? { batchId: activeBatchId } : {}); },
          }, '恢复批次'),
          h('button', {
            type: 'button',
            className: 'o1g-btn',
            disabled: !broker || !broker.running || Boolean(busyAction),
            onClick: () => { void runControl('restart', { service: 'worker' }); },
          }, '重启任务引擎'),
          h('button', {
            type: 'button',
            className: 'o1g-btn',
            disabled: !broker || !broker.running || Boolean(busyAction),
            onClick: () => { void runControl('restart', { service: 'resident' }); },
          }, '重启本地 LLM'),
          mode === 'local' && activeBatchId && h('button', {
            type: 'button',
            className: 'o1g-btn o1g-btn-danger',
            disabled: Boolean(busyAction),
            onClick: () => setConfirmCancel(true),
          }, '取消批次'),
          mode === 'monitor' && h('button', {
            type: 'button',
            className: 'o1g-btn',
            disabled: Boolean(busyAction) || !pair || pair.status !== 'paired_online',
            title: pair && pair.status === 'paired_online'
              ? '向配对的本地执行会话发送固定对账提醒'
              : '需先成功配对且对方本地会话在线',
            onClick: () => { void runControl('wake_local', activeBatchId ? { batchId: activeBatchId } : {}); },
          }, '唤醒配对会话'),
          h('button', {
            type: 'button',
            className: 'o1g-btn',
            disabled: Boolean(busyAction),
            onClick: () => { void runDoctorCheck(); },
          }, busyAction === 'doctor' ? '体检中…' : '环境体检'),
          broker && broker.configured && broker.valid && !broker.running && h('button', {
            type: 'button',
            className: 'o1g-btn o1g-btn-primary',
            disabled: Boolean(busyAction),
            onClick: () => { void runBrokerAction('start', false); },
          }, '启动 Broker'),
          broker && broker.running && broker.managed && h('button', {
            type: 'button',
            className: 'o1g-btn o1g-btn-danger',
            disabled: Boolean(busyAction),
            onClick: () => {
              if (broker.busy) setConfirmStopBroker(true);
              else void runBrokerAction('stop', false);
            },
          }, '停止 Broker'),
        ),

        confirmCancel && activeBatchId && h('div', { className: 'o1g-warn-box' },
          h('span', null, '确认取消当前批次并恢复本地 LLM？'),
          h('div', { className: 'o1g-warn-actions' },
            h('button', {
              type: 'button',
              className: 'o1g-btn o1g-btn-danger-solid',
              onClick: () => { void runControl('cancel', { batchId: activeBatchId, confirmCancel: true }); },
            }, '确认取消'),
            h('button', { type: 'button', className: 'o1g-btn', onClick: () => setConfirmCancel(false) }, '返回'),
          ),
        ),

        confirmStopBroker && h('div', { className: 'o1g-warn-box' },
          h('span', null, 'Broker 正在执行任务，强制停止会中断当前任务（重启后可对账恢复）。'),
          h('div', { className: 'o1g-warn-actions' },
            h('button', {
              type: 'button',
              className: 'o1g-btn o1g-btn-danger-solid',
              onClick: () => { void runBrokerAction('stop', true); },
            }, '强制停止'),
            h('button', { type: 'button', className: 'o1g-btn', onClick: () => setConfirmStopBroker(false) }, '取消'),
          ),
        ),

        (error || (notice && notice.tone === 'err')) && h('div', { className: 'o1g-err' }, error || notice.text),
        notice && notice.tone === 'ok' && h('div', { className: 'o1g-ok' }, notice.text),

        doctor && h('div', { className: 'o1g-card' },
          h('div', { className: 'o1g-kv' },
            h('strong', { style: { fontSize: '11px' } }, '只读体检'),
            h('button', { type: 'button', className: 'o1g-info-btn', onClick: () => setDoctor(null) }, '×'),
          ),
          h('div', { className: 'o1g-doc-list' },
            h('span', null, 'Node ' + (doctor.node ? doctor.node.version : '?') + (doctor.node && doctor.node.ok ? ' ✓' : ' ✗')),
            h('span', null, doctor.gpu && doctor.gpu.available
              ? (doctor.gpu.name + ' (' + formatGiB(doctor.gpu.freeMiB) + 'G 可用)')
              : 'GPU 探测不可用'),
            h('span', null, '配置: ' + (doctor.config && doctor.config.valid === true ? '有效 ✓' : (doctor.config && doctor.config.status === 'not provided' ? '未填写' : '异常 ✗'))),
            h('span', null, '隐私项: ' + (doctor.dshPrivacy && doctor.dshPrivacy.findings && doctor.dshPrivacy.findings.length > 0
              ? doctor.dshPrivacy.findings.map((f) => f.code).join(', ')
              : '无异常 ✓')),
          ),
        ),

        h('div', { className: 'o1g-card' },
          h('div', { className: 'o1g-kv' },
            h('span', { className: 'o1g-muted' }, '最近事件（脱敏）'),
            h('span', { className: 'o1g-muted' }, String(events.length)),
          ),
          events.length === 0
            ? h('div', { className: 'o1g-muted', style: { fontSize: '10px' } }, '暂无事件')
            : h('div', { className: 'o1g-events' },
              events.map((ev) => h('div', { key: String(ev.id || ev.ts + ev.code), className: 'o1g-event' },
                h('span', { className: 'o1g-event-code' }, formatEventTime(ev.ts) + ' ' + ev.code),
                h('span', { className: 'o1g-muted' }, formatEventMeta(ev.meta)),
              )),
            ),
        ),
      );
    }

    /**
     * Compact header pill showing current session's active mode (`monitor` / `local`).
     */
    function Only1GpuHeaderBadge(props) {
      const { sessionId } = props;
      const { snapshot, mode } = useOnly1GpuState(sessionId);
      if (mode !== 'monitor' && mode !== 'local') return null;
      const pair = snapshot && snapshot.pair ? snapshot.pair : null;
      const isBroken = pair && pair.status === 'pair_broken';
      const isWarn = pair && (pair.status === 'unpaired' || pair.status === 'paired_offline');
      const cls = isBroken
        ? 'o1g-badge o1g-badge-err'
        : (isWarn
          ? 'o1g-badge o1g-badge-warn'
          : (mode === 'monitor' ? 'o1g-badge o1g-badge-monitor' : 'o1g-badge o1g-badge-local'));
      const dotCls = isBroken
        ? 'o1g-dot o1g-dot-err'
        : (isWarn
          ? 'o1g-dot o1g-dot-warn'
          : (mode === 'monitor' ? 'o1g-dot o1g-dot-info' : 'o1g-dot o1g-dot-ok'));
      const title = (mode === 'monitor' ? '云端监控模式' : '本地执行模式')
        + (pair ? (' · ' + pairStatusLabel(pair) + (pair.message ? '：' + pair.message : '')) : '');
      return h('span', {
        className: cls,
        title,
      },
        h('span', { className: dotCls }),
        h('span', null, MODE_LABELS[mode]),
      );
    }

    /**
     * Bundle configuration form on Plugins -> Only1GPU (`plugins.bundle.config`).
     * Automatically manages Broker lifecycle based on configured state, and prompts
     * before stopping a running Broker when settings are changed.
     */
    function Only1GpuBundleConfig(props) {
      const { view } = props;
      const [loaded, setLoaded] = useState(false);
      const [configPath, setConfigPath] = useState('');
      const [autoManageBroker, setAutoManageBroker] = useState(true);
      const [brokerUrl, setBrokerUrl] = useState('');
      const [tokenFile, setTokenFile] = useState('');
      const [submitTimeoutMs, setSubmitTimeoutMs] = useState('1800000');
      const [broker, setBroker] = useState(null);
      const [busy, setBusy] = useState(false);
      const [message, setMessage] = useState(null);
      const [confirmPrompt, setConfirmPrompt] = useState(null);
      const [doctor, setDoctor] = useState(null);

      const loadState = useCallback(async () => {
        try {
          const data = await apiGet(API.state);
          if (data && data.config) {
            setConfigPath(data.config.configPath || '');
            setAutoManageBroker(Boolean(data.config.autoManageBroker));
            setBrokerUrl(data.config.brokerUrl || '');
            setTokenFile(data.config.tokenFile || '');
            setSubmitTimeoutMs(String(data.config.submitTimeoutMs || 1800000));
          }
          setBroker(data ? data.broker : null);
          setLoaded(true);
        } catch (err) {
          setMessage({ tone: 'err', text: err && err.message ? err.message : String(err) });
          setLoaded(true);
        }
      }, []);

      useEffect(() => { void loadState(); }, [loadState]);

      if (view === 'summary') {
        const text = !loaded
          ? '加载中…'
          : (broker && broker.running
            ? ('Broker 运行中（' + (STATE_LABELS[broker.state] || broker.state) + '）')
            : (configPath ? '已配置，Broker 未启动' : '未配置 Broker'));
        return h('span', { className: 'o1g-muted' }, text);
      }

      const submitSave = async (opts) => {
        setBusy(true);
        setMessage(null);
        try {
          const parsedTimeout = Number.parseInt(submitTimeoutMs, 10);
          const payload = {
            configPath: configPath.trim(),
            autoManageBroker,
            brokerUrl: brokerUrl.trim(),
            tokenFile: tokenFile.trim(),
            submitTimeoutMs: Number.isFinite(parsedTimeout) && parsedTimeout >= 1000 ? parsedTimeout : 1800000,
            confirmStopBroker: Boolean(opts && opts.confirmStopBroker),
            forceStop: Boolean(opts && opts.forceStop),
            saveOnly: Boolean(opts && opts.saveOnly),
          };
          const res = await apiPost(API.config, payload);
          if (res.status === 409 && res.data && res.data.needsStopConfirm) {
            setConfirmPrompt({
              message: res.data.message || res.data.error,
              busy: Boolean(res.data.broker && res.data.broker.busy),
              external: Boolean(res.data.external || (res.data.broker && !res.data.broker.managed && res.data.broker.running)),
              broker: res.data.broker,
            });
            return;
          }
          if (!res.ok || (res.data && res.data.ok === false)) {
            setMessage({ tone: 'err', text: (res.data && res.data.error) || ('HTTP ' + res.status) });
            return;
          }
          setConfirmPrompt(null);
          if (res.data && res.data.broker) setBroker(res.data.broker);
          setMessage({
            tone: 'ok',
            text: res.data && res.data.restartPending
              ? '配置已保存；当前旧 Broker 仍在运行，请在合适时停止/重启使其生效。'
              : '配置已保存。托管 Broker 将按配置自动启停。',
          });
          setTimeout(() => { void loadState(); }, 400);
        } catch (err) {
          setMessage({ tone: 'err', text: err && err.message ? err.message : String(err) });
        } finally {
          setBusy(false);
        }
      };

      const runBroker = async (action, force) => {
        setBusy(true);
        setMessage(null);
        try {
          const res = await apiPost(API.broker, { action, force: Boolean(force) });
          if (res.data && res.data.broker) setBroker(res.data.broker);
          if (res.data && res.data.busy && !force) {
            setConfirmPrompt({
              message: res.data.message,
              busy: true,
              external: false,
              stopOnly: true,
            });
          } else if (!res.ok || (res.data && res.data.ok === false)) {
            setMessage({ tone: 'err', text: (res.data && (res.data.error || res.data.message)) || ('HTTP ' + res.status) });
          } else {
            setConfirmPrompt(null);
            setMessage({ tone: 'ok', text: action === 'start' ? 'Broker 已启动' : 'Broker 已停止' });
          }
        } catch (err) {
          setMessage({ tone: 'err', text: err && err.message ? err.message : String(err) });
        } finally {
          setBusy(false);
        }
      };

      const runDoc = async () => {
        setBusy(true);
        try {
          const res = await apiPost(API.doctor, {});
          setDoctor(res.data || null);
        } catch (err) {
          setMessage({ tone: 'err', text: err && err.message ? err.message : String(err) });
        } finally {
          setBusy(false);
        }
      };

      const statusText = !broker
        ? '读取中…'
        : (broker.running
          ? ((broker.managed ? '运行中（插件托管）' : '运行中（外部进程）') + ' · ' + (STATE_LABELS[broker.state] || broker.state))
          : (broker.configured ? (broker.valid ? '已配置，未启动' : '配置有误') : '未配置（填入 configPath 后可自动托管）'));

      return h('div', { className: 'o1g-cfg' },
        h('div', { className: 'o1g-cfg-head' },
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 500 } },
            h('span', { className: dotClassForBroker(broker) }),
            h('span', null, statusText),
          ),
          h('button', {
            type: 'button',
            className: 'o1g-btn',
            disabled: busy,
            onClick: () => { void loadState(); },
          }, '刷新状态'),
        ),

        h('div', { className: 'o1g-cfg-field' },
          h('label', { className: 'o1g-cfg-label', htmlFor: 'o1g-config-path' }, 'Broker 配置文件路径 (configPath)'),
          h('input', {
            id: 'o1g-config-path',
            type: 'text',
            className: 'o1g-cfg-input',
            placeholder: '例如 C:\\only1gpu\\only1gpu.json',
            value: configPath,
            onChange: (e) => setConfigPath(e.target.value),
          }),
          h('span', { className: 'o1g-muted', style: { fontSize: '11px' } }, '清空并保存即可停止自动托管。'),
        ),

        h('div', { className: 'o1g-switch-row' },
          h('div', null,
            h('div', { className: 'o1g-cfg-label' }, '自动托管 Broker'),
            h('div', { className: 'o1g-muted', style: { fontSize: '11px' } }, '配置有效时自动启动，关停/卸载插件时自动关闭（若检测到外部 Broker 则直接复用）。'),
          ),
          h('button', {
            type: 'button',
            role: 'switch',
            'aria-checked': autoManageBroker,
            className: 'o1g-switch',
            disabled: busy,
            onClick: () => setAutoManageBroker((v) => !v),
          }, h('span', { className: 'o1g-switch-thumb' })),
        ),

        h('div', { className: 'o1g-grid2' },
          h('div', { className: 'o1g-cfg-field' },
            h('label', { className: 'o1g-cfg-label', htmlFor: 'o1g-url' }, 'Broker 地址（可选）'),
            h('input', {
              id: 'o1g-url',
              type: 'text',
              className: 'o1g-cfg-input',
              placeholder: 'http://127.0.0.1:17890',
              value: brokerUrl,
              onChange: (e) => setBrokerUrl(e.target.value),
            }),
          ),
          h('div', { className: 'o1g-cfg-field' },
            h('label', { className: 'o1g-cfg-label', htmlFor: 'o1g-timeout' }, '批量超时 (毫秒)'),
            h('input', {
              id: 'o1g-timeout',
              type: 'number',
              className: 'o1g-cfg-input',
              value: submitTimeoutMs,
              onChange: (e) => setSubmitTimeoutMs(e.target.value),
            }),
          ),
        ),

        h('div', { className: 'o1g-cfg-field' },
          h('label', { className: 'o1g-cfg-label', htmlFor: 'o1g-token-file' }, '令牌文件路径（可选，默认从 configPath 推导）'),
          h('input', {
            id: 'o1g-token-file',
            type: 'text',
            className: 'o1g-cfg-input',
            placeholder: '留空自动使用 dataDir/broker.token',
            value: tokenFile,
            onChange: (e) => setTokenFile(e.target.value),
          }),
        ),

        confirmPrompt && h('div', { className: 'o1g-warn-box' },
          h('span', null, confirmPrompt.message),
          h('div', { className: 'o1g-warn-actions' },
            confirmPrompt.stopOnly
              ? h('button', {
                  type: 'button',
                  className: 'o1g-btn o1g-btn-danger-solid',
                  disabled: busy,
                  onClick: () => { void runBroker('stop', true); },
                }, '强制停止 Broker')
              : (!confirmPrompt.external && h('button', {
                  type: 'button',
                  className: confirmPrompt.busy ? 'o1g-btn o1g-btn-danger-solid' : 'o1g-btn o1g-btn-primary',
                  disabled: busy,
                  onClick: () => { void submitSave({ confirmStopBroker: true, forceStop: confirmPrompt.busy }); },
                }, confirmPrompt.busy ? '强制停止并应用' : '停止 Broker 并应用')),
            !confirmPrompt.stopOnly && h('button', {
              type: 'button',
              className: 'o1g-btn',
              disabled: busy,
              onClick: () => { void submitSave({ saveOnly: true }); },
            }, '仅保存（稍后重启）'),
            h('button', {
              type: 'button',
              className: 'o1g-btn',
              disabled: busy,
              onClick: () => setConfirmPrompt(null),
            }, '取消'),
          ),
        ),

        message && h('div', { className: message.tone === 'err' ? 'o1g-err' : 'o1g-ok' }, message.text),

        h('div', { className: 'o1g-warn-actions' },
          h('button', {
            type: 'button',
            className: 'o1g-btn o1g-btn-primary',
            disabled: busy,
            onClick: () => { void submitSave({}); },
          }, busy ? '处理中…' : '保存配置'),
          broker && broker.configured && broker.valid && !broker.running && h('button', {
            type: 'button',
            className: 'o1g-btn',
            disabled: busy,
            onClick: () => { void runBroker('start', false); },
          }, '启动 Broker'),
          broker && broker.running && broker.managed && h('button', {
            type: 'button',
            className: 'o1g-btn o1g-btn-danger',
            disabled: busy,
            onClick: () => { void runBroker('stop', false); },
          }, '停止 Broker'),
          h('button', {
            type: 'button',
            className: 'o1g-btn',
            disabled: busy,
            onClick: () => { void runDoc(); },
          }, '环境与隐私体检'),
        ),

        doctor && h('div', { className: 'o1g-card' },
          h('div', { className: 'o1g-doc-list' },
            h('span', null, 'Node: ' + (doctor.node ? doctor.node.version : '?') + (doctor.node && doctor.node.ok ? ' ✓' : ' ✗')),
            h('span', null, 'GPU: ' + (doctor.gpu && doctor.gpu.available ? (doctor.gpu.name + ' · 可用 ' + formatGiB(doctor.gpu.freeMiB) + ' GB') : '未检测到 NVIDIA GPU')),
            h('span', null, '配置: ' + (doctor.config && doctor.config.valid === true ? '校验通过 ✓' : (doctor.config && doctor.config.status === 'not provided' ? '未填写' : ('无效：' + (doctor.config && doctor.config.error))))),
            h('span', null, 'DSH 隐私检查: ' + (doctor.dshPrivacy && doctor.dshPrivacy.findings && doctor.dshPrivacy.findings.length > 0
              ? doctor.dshPrivacy.findings.map((f) => '[' + f.level + '] ' + f.code).join(' · ')
              : '无异常 ✓')),
          ),
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const removeStyles = mountStyles();
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => removeStyles, 'only1gpu: client styles');
        }

        const injectSessionId = (sessionId) => ({ sessionId });

        ctx.slots.inject('conversation.input.model.options', () =>
          ctx.slots.register({
            name: 'conversation.input.model.options',
            id: 'only1gpu-mode-switch',
            order: 20,
            inject: injectSessionId,
          }, Only1GpuModelOptions),
        );

        ctx.slots.inject('conversation.input.model.pane', () =>
          ctx.slots.register({
            name: 'conversation.input.model.pane',
            key: 'only1gpu',
            inject: injectSessionId,
          }, Only1GpuControlPane),
        );

        ctx.slots.inject('conversation.session.header.actions', () =>
          ctx.slots.register({
            name: 'conversation.session.header.actions',
            id: 'only1gpu-mode-badge',
            order: -4,
            inject: injectSessionId,
          }, Only1GpuHeaderBadge),
        );

        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register({
            name: 'plugins.bundle.config',
            key: 'dsh-only1gpu',
          }, Only1GpuBundleConfig),
        );
      },
    };
  },
});
