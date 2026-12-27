# zai-usage — agent notes

OpenCode V2 plugin: Z.AI GLM Coding Plan usage widget + agent quota warnings,
in the TUI sidebar and in the OpenCode Desktop session header.
npm package `opencode-zai-usage-guard`, plugin id `zai-usage`.

Read [DECISIONS.md](DECISIONS.md) before changing behavior, adding options,
touching the warning pipeline, or cutting a release — it holds the rationale
(D-numbers), verified behaviors, and the testing recipes. `bun test`
and `bun run typecheck` must pass before every commit.

Since v0.2 the plugin is also a **Model Hub**: `hub.ts` (pure quota, pace,
bounded history and dashboard rules), `routing.ts` (JSONC config loader,
validation and advisory recommendations), `model-routing.example.jsonc`
(read-only fallback for `~/.config/opencode/model-routing.jsonc`), and four
agent tools (`usage_snapshot`, `model_catalog`, `model_recommendations`,
`model_routing_setup`).
Agents and orchestrators must take a fresh usage reading — `/model-hub` in
the UI, or `usage_snapshot` as the tool equivalent — then use
`model_recommendations`/`model_catalog` before EVERY delegation or worker
launch, including small single tasks, parallel batches, retries, follow-ups,
continuations and inherited/default selections. Never assign exhausted or
limited models (or missing/stale/incomplete/unavailable readings — unknown is
not healthy); never let an agent default or inherited session model bypass
the check; preserve explicit user model choices and workspace
restrictions/permissions; no automatic switching. Implementation prefers
capable cheaper models first (e.g. DeepSeek Flash, HY Flash, or an eligible
cheap Z.AI model) with independent review by a stronger model; the
orchestrator is normally a cheap capable coordinator that delegates instead of
doing substantive work itself, consulting a stronger eligible model only for
genuinely complicated multi-step work. Reserve strongest models for complex
precision, 3D and review (e.g. GPT Sol when available/allowed). The legacy Z.AI
widget, `zai_usage` tool and warning pipeline remain intact for compatibility;
the old `/zai-usage` slash/palette command has been removed in favour of
`/model-hub`.
Go quota comes only from OpenCode's supported `/api/experimental/usage/limits`;
ChatGPT/Codex and Gemini report explicit unavailability when no authorized
integration exposes them — never extract provider tokens or probe credentials.

The author's running OpenCode loads this plugin from this checkout: every save
hot-reloads. Land each file in one write, in a state that loads.

Invariants — each links to its why in DECISIONS.md:

- Keep the `/** @jsxImportSource @opentui/solid */` pragma on line 1 of `tui.tsx` (D15).
- After any change to `gui/src`, `usage.ts`, `hub.ts` or `rpc.ts`, rebuild `gui/init.js`
  (`bun run build:gui`) and keep it byte-identical to that build; `bun run
  check:gui` must pass (D20).
- Build the Desktop part with esbuild only. Vite and tsdown bundle through
  rolldown, whose output calls `Object.setPrototypeOf`; the app's window VM
  has no such function and the part fails to load (D20).
- Keep `capabilities = ["server-write"]` in `gui/plugin.toml`: the app lets a
  window call the plugin's RPC only under it (D20).
- A render in `gui/src` never fires a signal and never asks for a redraw: a
  fire from inside a render loops the redraw. It may change plain state; an
  event handler or a `task.defer` fires the `ctx.CreateSignal()` (D20).
- Keep `gui/plugin.toml`'s `id` at `zai-usage` and its `version` equal to
  package.json's: a release bumps both (D14, D16, D20).
- Keep `solid-js` on 1.x (D19).
- Keep the key-resolution order in `index.ts` intact, credential store included (D3).
- Keep plugin id `zai-usage` and npm name `opencode-zai-usage-guard` as they are (D14).
- Keep every `exports` target covered by `files` in package.json, and everything
  the app reads from `gui/` in `files` (D18); ship `hub.ts`, `hubDisplay.ts`,
  `routing.ts`, `policy.ts`, `orchestrator.ts`, `claude.ts`,
  `claude-statusline.ts`, `peak.ts`, `peakEval.ts`, `model-routing.example.jsonc` and
  `model-routing.local.example.jsonc` too.
- Folder routing rules (`.opencode/model-routing.jsonc`) are resolved per
  request/session working directory with ancestor inheritance; never cache
  them globally across directories/sessions. Restrictions stack restrictively,
  fail closed when invalid, and never broaden OpenCode `provider.use`
  policies (D32). Read only policy metadata from OpenCode configs — never
  credentials, prompts or unrelated settings.
- The bundled `orchestrator` agent registers through `ctx.agent.transform` only
  when `editor.get("orchestrator")` is absent; never overwrite an existing
  user/project agent, never touch other agents, keep mode `subagent` with the
  two narrow deny rules, and keep its prompt free of models, hardcoded paths
  and global instruction dependencies (D33).
- Claude usage is opt-in twice: folder `claudeUsage: true` plus policy
  allowing `claude-agent`, and a user-configured Claude Code statusLine
  command. Never read credentials/keychain or edit Claude settings
  automatically, never log statusLine stdin, store only sanitized quota
  windows with an owner-only atomic state file, and preserve existing
  statusLine output via explicit `--forward` only. Rebuild `gui/init.js`
  after `gui/src` changes (D34).
- Peak schedules live only in routing config (`peak.providers` + per-model
  `peak`, `peak.nearPeakMinutes` default 30) and are evaluated by `peak.ts`.
  Missing schedule is unknown, never confirmed off-peak; never re-charge
  metered usage or present peak-adjusted forecasts as observed; peak must
  never bypass workspace policy/limited quotas or explicit model overrides.
  Keep Z.AI credits vs legacy plan rates and other-provider verdicts in sync
  with README/DECISIONS/MODEL_BUDGET (D35). The Desktop window VM has no
  `Intl` and no `globalThis`: keep GUI-imported modules free of both.
  `peak.ts` is GUI-safe types/constants/fixed-offset helper; all IANA/Intl
  evaluation lives in server-only `peakEval.ts`, and `gui/check.mjs` rejects
  `Intl.` and `globalThis` in the built entry (D36).
- The Model Hub dashboard command must not use `/usage` (the host owns it):
  `/model-hub`, with a keyboard binding (D28). Do not restore the removed
  legacy `/zai-usage` slash/palette command/alias; agents must check current
  usage via `/model-hub` or a fresh `usage_snapshot` before routing with
  `model_recommendations` (D37).
- Pre-dispatch delegation guard (D38): `dispatchGuard` (default true) may block
  only direct `subagent` tool calls whose resolved model is known, fresh and
  actually `limited` or fully exhausted; never block pace-only warnings, unknown,
  stale, incomplete/unavailable readings, policy or Code Mode `agent()` (no
  supported rejection hook there), never auto-switch models, and fail open on
  resolution/internal errors. Cleanup disposes the tool hook; `dispatchGuard:
  false` disables it.
- Bundled portable guidance/prompts must stay free of local paths, hardcoded
  model IDs and provider priority; model_routing_setup stays read-only and
  must instruct approval + merge-preserving existing configs (D33, D38).
- Releases are tag-driven; the tag must equal package.json `version` (D16).
- Write nothing into an idle session, and wake nobody without a running
  subagent: a crossing holds an idle target as owed (`WarnedSession.owed`)
  and `deliverOwed` tells it on `session.execution.started` (D24).
  `resume: true` goes only to a session whose own run has ended while a
  subagent of its own is still running, or inside `warnWakeWindowMs` —
  never at a reset, never to a mid-run session, and only after a liveness
  re-read right before the send (D25).
