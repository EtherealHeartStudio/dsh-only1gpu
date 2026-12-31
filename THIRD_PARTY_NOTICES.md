# Third-Party Notices

This project (`dsh-only1gpu`) has zero runtime npm dependencies and uses only Node.js built-in modules.
The following open-source projects (both MIT-licensed) inspired architectural patterns used here:

## 1. `xiaoxiao150/vram-switcher` (MIT)
- Inspired patterns: single-local-GPU exclusive switching concept between a resident LLM server and an on-demand worker, VRAM free-memory gate before handoff, and thin DSH tool wrapper returning canonical JSON payloads.

## 2. `JOJO-Adam/dsh-comfyui` (MIT)
- Inspired patterns: ComfyUI API workflow validation/rejection of UI-format graphs, `/prompt` + `/queue` + `/history/{prompt_id}` + `/interrupt` + `/free` lifecycle separation, and output artifact collection across images, gifs, videos, and audio.

Both projects are referenced conceptually; no proprietary assets, secrets, or user-specific configurations are bundled.
