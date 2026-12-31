# Only1GPU

Single-local-GPU mutual exclusion coordinator between a resident LLM service and on-demand batch workers (ComfyUI, generic HTTP, or CLI command).

## How to use (no slash commands required)

1. Open **Plugins → Only1GPU** and fill in `configPath` (your local broker JSON config).
2. Keep **Auto-manage broker** enabled to start and stop the broker automatically based on whether it is configured. If you change settings while a broker is running, the panel prompts you before stopping it (or lets you save for later).
3. In any session, open the **model menu** and pick a mode on the **Only1GPU** 3-way switch:
   - **Off** (default): normal session with zero `gpu_*` tools.
   - **Cloud Monitor**: hides all inherited file/shell/other tools and exposes only redacted `gpu_status` (with 1-to-1 pair status and aggregate peer counts), `gpu_events`, allow-listed `gpu_control` (`pause` / `resume` / `retry` / `restart` / `wake_local`), and `gpu_setup_pair`.
   - **Local Exec**: adds `gpu_status`, `gpu_submit_batch`, `gpu_batch_status`, `gpu_batch_cancel`, and `gpu_setup_pair` for local LLM creative sessions.
4. **Guided dual-session setup & 1-to-1 pairing across projects**: when you enable **Cloud Monitor** or **Local Exec** on a new unpaired session, the agent automatically sends a one-time message asking whether to create two new sessions in the same project (**单卡本地执行** + **单卡云端监控**) and pair them 1-to-1 (without modifying existing chats or the global default model). You can also click **同项目一键创建并配对双会话** directly in **Status / Control**, or copy/paste session IDs manually.
5. **Model placement warnings**: switching to **Cloud Monitor** while a local or unconfirmed model is selected prompts before proceeding (since batch runs stop the local LLM). Switching to **Local Exec** while a cloud or unconfirmed model is selected prompts before proceeding (to prevent prompts from leaving the machine).

## Privacy boundary

Prompts, workflows, local file paths, model names, client job IDs, session titles, and raw error text stay local. Model-facing `gpu_status` only returns aggregate peer counts and redacted pair status enums (no session IDs, titles, or chat history), and `wake_local` delivers a fixed reconciliation reminder solely to the paired local session with no free text. The local UI displays session IDs only so you can copy and verify your own pairs.

## Limitations

- Changing configuration while a batch is actively running asks before interrupting; interrupted jobs reconcile idempotently on restart.
- Disabling the plugin immediately removes session-scoped tools and stops any plugin-managed broker (externally started CLI brokers keep running until stopped manually).
