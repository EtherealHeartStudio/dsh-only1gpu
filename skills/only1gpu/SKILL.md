---
name: only1gpu
description: How to run GPU batch jobs and coordinate paired monitor/local sessions safely through dsh-only1gpu without colliding with a resident local LLM.
---

# Only1GPU Tool Usage

Use `dsh-only1gpu` when a local GPU is shared between a resident LLM and on-demand workers such as ComfyUI, an async HTTP worker, or a CLI command.

## Session Modes & 1-to-1 Pairing

- **Off (default)**: normal session with zero `gpu_*` tools.
- **Cloud Monitor** (use a cloud model): all inherited file/shell/other tools are masked. Only `gpu_status`, `gpu_events`, `gpu_control` (`pause`, `resume`, `retry`, `restart`, `wake_local`), and `gpu_setup_pair` are exposed.
- **Local Exec** (use a local model): exposes `gpu_status`, `gpu_submit_batch`, `gpu_batch_status`, `gpu_batch_cancel`, and `gpu_setup_pair`.
- Each monitor session pairs **1-to-1** with one local execution session by session ID in the UI panel (**Model menu → Status / Control**). Separate projects can maintain separate pairs.
- When an unpaired session first enables a mode, ask the user whether to create a fresh `Cloud Monitor + Local Exec` pair in the same project and pair them 1-to-1. Only call `gpu_setup_pair({ confirm: true })` after explicit user confirmation; it creates blank sessions with session-local models without touching existing chats or the global default model.
- Model-facing `gpu_status` returns aggregate `peers` counts and redacted `pair` status (`unpaired`, `paired_online`, `paired_offline`, `pair_broken`, plus `reason`) with no session IDs, titles, or chat content.
- `wake_local` only wakes the paired online local execution session with a fixed reconciliation reminder (no free text). If pairing is incomplete, offline, or broken, ask the user to fix it in the **1 对 1 配对** card.

## Batch Execution Rules

1. **Check status first when uncertain** via `gpu_status`.
2. **Pass native API JSON or `payloadFile`** to `gpu_submit_batch`:
   - For ComfyUI workers, pass the **API format** prompt graph (top-level node-ID map where each node has `class_type`), never the UI export format (`{ nodes: [], links: [] }`).
   - Prefer `payloadFile` for large specs so prompts and graphs stay out of model context. The broker reads and validates the file before stopping the resident LLM.
3. **Understand blocking semantics**:
   - `gpu_submit_batch` blocks until the batch completes, fails, pauses, or is cancelled, and waits for the resident LLM to be restored before returning.
   - If the broker hits a circuit breaker threshold, it pauses the batch and restores the resident LLM automatically.
4. **Error handling**:
   - **Non-retryable** (fix the input before resubmitting): `WORKFLOW_INVALID`, `MISSING_MODEL_OR_NODE`, `SPEC_FILE_MISSING`, `CONFIG_INVALID`.
   - **Retryable** (broker retries up to `maxAttempts` with backoff): `OOM`, `WORKER_CRASH`, `TRANSIENT`, `TIMEOUT`, `NO_PROGRESS`.
   - **System / operator**: `CANCELLED`, `PAUSED`, `LOCK_HELD`, `VRAM_GATE_TIMEOUT`, `RESIDENT_RESTORE_FAILED`.
