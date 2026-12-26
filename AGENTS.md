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
(copied by default to `~/.config/opencode/model-routing.jsonc`), and three
agent tools (`usage_snapshot`, `model_catalog`, `model_recommendations`).
The legacy Z.AI widget, `zai_usage` tool and warning pipeline remain intact.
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
  the app reads from `gui/` in `files` (D18); ship `hub.ts`, `routing.ts` and
  `model-routing.example.jsonc` too.
- The Model Hub dashboard command must not use `/usage` (the host owns it):
  `/model-hub`, with a keyboard binding (D28).
- Releases are tag-driven; the tag must equal package.json `version` (D16).
- Write nothing into an idle session, and wake nobody without a running
  subagent: a crossing holds an idle target as owed (`WarnedSession.owed`)
  and `deliverOwed` tells it on `session.execution.started` (D24).
  `resume: true` goes only to a session whose own run has ended while a
  subagent of its own is still running, or inside `warnWakeWindowMs` —
  never at a reset, never to a mid-run session, and only after a liveness
  re-read right before the send (D25).
