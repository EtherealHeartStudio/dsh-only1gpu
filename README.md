# dsh-only1gpu

单张本地 GPU 的独占调度 Broker 与 DeepSeek Harness (`0.4.0-rc.2`) 插件。
Zero-dependency Node.js (`>=22.13.0`, ESM) broker and DSH Web/Host plugin for exclusive single-local-GPU scheduling between a resident LLM service and on-demand batch workers.

## 特性 / Features

- **零外部运行时依赖**：仅使用 Node.js 内置模块（`node:sqlite`, `node:http`, `node:fs`, `node:child_process`, `node:crypto`, `node:test`）；Web `client.js` 为零构建单文件，仅依赖宿主 `react` 与 `--dsw-alias-*` 主题变量。
- **单卡互斥与串行状态机**：`IDLE | RESIDENT_READY | SWITCHING_TO_WORKER | RUNNING_BATCH | SWITCHING_TO_RESIDENT | RECOVERING | PAUSED`，保证同一时刻只有一个服务占用 GPU。
- **纯 UI 操作（零斜杠命令依赖）**：模型菜单内提供 **`关 | 云端监控 | 本地执行`** 三档分段开关、**`状态/控制 ›`** 240px 控制面板（显存、进度、启停控制、脱敏事件、只读体检）与顶部会话角标。
- **跨项目 1 对 1 会话配对与引导建对**：新会话首次开启「云端监控」或「本地执行」且尚未配对时，会自动发送一次引导消息询问是否在同一项目中新建一对空白双会话并自动配对（确认后通过 `gpu_setup_pair` 或面板内 **同项目一键创建并配对双会话** 按钮完成，不影响现有对话与全局默认模型）。每个「云端监控」会话与一个「本地执行」会话通过会话 ID 独占对称配对，支持不同项目开多组独立会话对；配对未完成、对方离线或异常时给出明确提示，`wake_local` 仅唤醒当前配对且在线的本地执行会话。
- **双向模型不匹配提示**：切到「云端监控」但选中本地/未确认模型，或切到「本地执行」但选中云端/未确认模型时弹出确认提醒。
- **Broker 自动托管与配置变更提示**：在 **插件 → Only1GPU** 填写 `configPath` 并开启自动托管后，随插件自动启停（若已有外部 Broker 则直接复用）；修改配置且 Broker 正在运行时会弹出提示（停止并应用 / 仅保存 / 取消）。
- **VRAM 显存门禁与 SQLite 崩溃恢复**：通过 `nvidia-smi`（可配 `auto | nvidia-smi | none`）门禁显存；`DatabaseSync`（WAL）持久化 `batches / jobs / events`，重启后 `reconcileOnStart()` 对账 worker 历史，避免重复提交已完成任务。
- **严格隐私脱敏边界**：prompt、workflow JSON、本地路径、模型名、`clientJobId`、会话标题与原始报错仅留本地；模型侧 `gpu_status` 只返回聚合 `peers` 计数与脱敏 `pair` 状态枚举（不含会话 ID），`GET /status` 与 `GET /events` 经过白名单过滤。
- **可插拔引擎适配器**：内置 `comfyui`、`http`、`command` 三类适配器，支持可选 `resident.preStopHook` / `resident.postStartHook` HTTP 钩子。

## 目录结构 / Layout

- `index.js` — DSH Host 插件入口
- `client.js` — 零构建 Web UI（模型菜单三档开关、状态/控制/配对面板、顶部角标、插件配置页）
- `src/shared/` — 错误码分类（`errors.js`）、配置加载校验（`config.js`）、白名单脱敏（`redact.js`）
- `src/broker/` — 单实例锁（`lock.js`）、SQLite 账本（`ledger.js`）、显存探针（`gpu.js`）、进程/端口适配器（`process.js`）、Worker 适配器（`adapters/`）、核心状态机（`broker.js`）、本地鉴权 HTTP 服务（`server.js`）、守护启动（`service.js`）
- `src/plugin/` — Broker HTTP 客户端（`client.js`）、只读隐私/环境诊断（`doctor.js`）、会话模式与 1 对 1 配对存储（`session-modes.js`）、Broker 自动托管（`supervisor.js`）、Host 作用域隔离与认证路由（`index.js`）
- `src/cli.js` — 命令行工具 `only1gpu-broker`
- `examples/` — `strata-comfyui.json`、`ollama-comfyui.json` 配置模板

## 快速开始 / Quickstart

### 在 DSH 中使用（推荐，纯 UI）

```bash
dsh plugin --profile desktop add github:EtherealHeartStudio/dsh-only1gpu
```

1. 安装 `dsh-only1gpu` 后打开 **插件 → Only1GPU**，填入本地 Broker 配置文件路径（`configPath`）并保持 **自动托管 Broker** 开启。
2. 在项目里打开两个会话，通过模型菜单的 **单卡模式** 分别设为 **`本地执行`**（选择本地模型）和 **`云端监控`**（选择云端模型）。
3. 新会话开启模式后，可直接按 Agent 的引导回复确认，或在 **状态/控制 › → 1 对 1 配对** 中点击 **同项目一键创建并配对双会话**；也可以复制一侧会话 ID 粘贴到另一侧点 **配对**。不同项目可分别建立独立会话对。

### 命令行独立运行 Broker（可选）

```bash
# 1. 只读检查当前环境（Node 版本、nvidia-smi、可选配置与 DSH 隐私项）
node ./src/cli.js doctor --config ./examples/ollama-comfyui.json

# 2. 启动 Broker（默认监听 127.0.0.1:17890）
node ./src/cli.js start --config ./my-only1gpu.json

# 3. 查询脱敏状态 / 暂停 / 恢复 / 取消
node ./src/cli.js status --config ./my-only1gpu.json
node ./src/cli.js pause --config ./my-only1gpu.json
node ./src/cli.js resume --config ./my-only1gpu.json
node ./src/cli.js cancel --batch <batchId> --config ./my-only1gpu.json

# 4. 运行全部测试
npm test
```

## 隐私检查清单 / Privacy Checklist

- [x] Broker 默认仅绑定 `127.0.0.1`，除非显式开启 `allowNonLoopback: true`。
- [x] 所有 HTTP 接口均强制 Bearer Token 鉴权（`timingSafeEqual`），令牌保存在 `<dataDir>/broker.token`（POSIX `0600`）。
- [x] `GET /status` 与 `GET /events` 经过白名单 `redactStatus` / `redactEvent`，绝不输出 `prompt`、`spec_json`、`payloadFile`、`clientJobId`、本地路径、模型名或 `messageLocal`。
- [x] `gpu_status` 对模型侧仅返回聚合 `peers` 计数与脱敏 `pair` 状态，绝不暴露对方会话 ID、标题或对话内容。
- [x] `only1gpu-broker doctor` 为严格只读，不会修改任何 DSH profile、配置文件或本地数据。
- [x] 源码中无硬编码机器路径、端口、模型名或密钥；示例文件仅包含占位配置。

## 说明 / Notes

- 本项目在 Node.js `v22.23.1` 上运行；`node:sqlite` 在 Node 22 中仍带有实验性标记，`cli.js` / `service.js` 仅屏蔽 SQLite 实验性提示，保留其他警告。
- `resident.preStopHook` / `resident.postStartHook` 仅作可选 HTTP POST 钩子；本版本不包含云端守护进程、Windows Service 封装或 Strata 私有 KV 槽位读写。
- 详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
