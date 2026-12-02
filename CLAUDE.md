## GroupChat (playground)
Prototype: multiple LLM agents + a human user in one group chat UI.

### Docs
- Product scratchpad/backlog: `local/PROD.md`
- Current MVP plan + progress: `local/feat-groupchat-mvp.md`

### Dev
```bash
cd web
npm install
npm run dev
```

### Current behavior (Phase 1)
- Mention-based triggering only: agents reply only when mentioned via `<at>Alias</at>` (composer `@` picker inserts this tag).
- Per-agent single-flight; messages during generation are batched into one follow-up trigger (no trigger queue).
- Optional “Use real LLM” in sidebar: OpenAI-compatible `/v1/chat/completions` streaming with configurable base URL + API key (stored in localStorage).
