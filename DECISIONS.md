# DECISIONS — project memory

Maintainer-side record for `opencode-zai-usage`: what was built, why it works this
way, what was verified, and what is still open. The [README](README.md) is the
user-facing doc; this file is the why behind it, so future work does not have to
rediscover it. Updated: 2026-12-09 (v0.1.0 released).

## Current state

- Repo: https://github.com/MAST1999/opencode-zai-usage (public, MIT)
- npm: `opencode-zai-usage-guard` — v0.1.0, `latest`
- Releases: tag `vX.Y.Z` → Release workflow → tests → tag/version check → tarball
  smoke test → npm publish (trusted publishing) → GitHub Release with the tarball
- CI: green on main (`bun install --frozen-lockfile`, typecheck, 64 tests)
- Plugin id is `zai-usage` (from `Plugin.define`); the npm package name is
  `opencode-zai-usage-guard` — intentionally different, see D14

## Open items

1. Trusted publishing is not configured yet: npmjs.com → the package → Settings →
   add trusted publisher with owner `MAST1999`, repo `opencode-zai-usage`, workflow
   `release.yml`, environment `npm`. Until then the publish job cannot authenticate;
   v0.1.0 only passed because the hand-published version already existed and the
   job skips existing versions.
2. awesome-opencode listing — entry prepared at `.github/awesome-opencode-entry.yaml`.
   Their rules require 25+ stars and 30+ days of repo age (eligible ~2027-01-08 with
   stars). Submission: fork the list, copy the file to `data/plugins/opencode-zai-usage-guard.yaml`, open a PR.
3. The TUI toast still needs an on-screen confirmation — look for "Z.AI quota"
   toasts around the crossing times. The synthetic warning and restore ping are
   confirmed live: 2026-12-09, 5h window at 95% — delivered to a real active session,
   which acknowledged and continued after the reset.

## Decision log

### Widget and data

- **D1 — shows used, not remaining.** Bars, percentages, and colors all express
  how much of each window is spent.
- **D2 — four files.** `index.ts` (server part: keys, fetch, cache, warnings, RPC),
  `tui.tsx` (TUI part: widget, toasts, commands), `rpc.ts` (`zai.usage` JSON-Schema
  contract), `usage.ts` (pure logic; all tests). Modeled on voicebox-announce.
- **D3 — key resolution order** (matches what OpenCode itself does; keep it):
  `apiKey` option → `ZAI_API_KEY` / `ZAI_CODING_PLAN_API_KEY` / `ZHIPU_API_KEY` env →
  V2 credential store (`opencode.db`, read-only, active entries only) → legacy
  `auth.json` → provider `settings.apiKey`. A rejected key invalidates the cache, so
  rotation is picked up without a restart. Hard-won fact: the working key lives in
  the credential store — keys in config files were stale and caused `code 1000`
  auth failures.
- **D4 — window semantics from `unit`/`number`** (3x5 = 5h, 6x1 = weekly),
  `TIME_LIMIT` entries are the MCP tool allowance. The endpoint always answers
  HTTP 200; business status is in the body. Token windows are percentage-only (the
  API never exposes absolute limits — do not invent them). Parsing degrades to empty
  output, never throws.
- **D5 — refresh triggers:** every finished turn (+4s billing settle, 60s floor),
  5-min ticker while visible, click, forced RPC. Peak indicator: Mon–Fri
  14:00–18:00 UTC+8, fixed offset, `peak 1×` / `off-peak 0.5×`.

### Quota warnings

- **D6 — delivery via `ctx.session.synthetic` + TUI toast.** No system-prompt
  request hook (rejected: it mutates every request while active). The plugin never
  auto-interrupts; Esc stays human.
- **D7 — hybrid wake.** Sessions active within `warnActiveWindowMs` (10 min) get
  `resume: true` (acknowledge, pause, tell the user); mid-run and stale sessions get
  `resume: false` — parked at zero cost, read at the next model call or turn.
  Verified: a parked message steers a running session within one model call.
- **D8 — targets.** Sessions in this location whose model comes from the provider.
  Subagent child sessions are skipped: the parent is warned and told not to start
  new subagents; waking a child mid-run would disrupt the parent's coordination.
- **D9 — coding windows only.** MCP windows never trigger the pause warning: that
  cap disables tools, it does not stop the model.
- **D10 — dedup and hysteresis.** One warning per (window, reset cycle); re-arm only
  below threshold minus 5. State in `ctx.storage` survives restarts and hot-reloads.
  Deterministic IDs (`msg_zai-warn-<windowsHash>-<resetAt>-<sessionID>`) make
  delivery idempotent. Simultaneous crossings merge into one message. Toasts and
  pings are claimed server-wide in shared storage, so one toast per crossing.
- **D11 — restore ping.** When a warned cycle rolls over (or usage drops sharply
  after the scheduled reset — the pre-reset guard), warned sessions get a
  `resume: true` ping with the new usage so they continue autonomously; if another
  window is still over, the ping says keep pausing. Failed pings retry. Skipped when
  usage is already back over the threshold.
- **D12 — periodic server-side check** every `warnPeriodicMs` (5 min; 0 disables),
  so crossings caused by other projects still warn this location, and reset pings
  fire while every warned session is parked.
- **D13 — `simulate` RPC** runs the full warning pipeline against a fake snapshot
  with real delivery — throwaway sessions only.

### Publishing and release

- **D14 — names.** Repo `opencode-zai-usage` (GitHub names are per-owner); npm
  `opencode-zai-usage-guard` because `opencode-zai-usage` was taken by a
  display-only plugin. Plugin id stays `zai-usage` everywhere (command, message
  prefix, storage keys).
- **D15 — ship TypeScript source, no build step** (the official docs pattern).
  Critical detail: an installed package's `tui.tsx` transpiles with bun's default
  React JSX, so `tui.tsx` must carry `/** @jsxImportSource @opentui/solid */` on
  line 1; `tsconfig.json` sets the same source, so typecheck agrees. Verified by
  importing the installed file with plain bun. The peer opencode-zai-limits
  precompiles with babel-preset-solid instead — both work; source is simpler.
- **D16 — release pipeline** mirrors opencode-zai-limits: tag → CI via
  `workflow_call` (a tag cannot ship with a failing build) → tag must equal
  package.json version → `npm pack` + tarball smoke test → publish via trusted
  publishing (OIDC, no stored token) → GitHub Release with the tarball. Existing
  versions are skipped, so re-runs are safe. Actions pinned by SHA.
- **D17 — bootstrap publish by hand.** npm's trusted-publisher setting needs an
  existing package, so v0.1.0 was published manually (OTP), then the tag ran the
  pipeline with the publish step skipped.
- **D18 — `files` ships exactly** `index.ts`, `tui.tsx`, `rpc.ts`, `usage.ts`,
  README, LICENSE (7 files, 27.7 kB). Tests and `.github` stay out.
- **D19 — peers stay as declared** (the host provides them); `solid-js` is pinned
  `>=1.9.12 <2` — Solid 2 types mismatch the TUI runtime.

## Verified behaviors

- Live warning round trip in a throwaway session: warning received and
  acknowledged, agent paused; restore ping after rollover, agent resumed.
- First production crossing 2026-12-09: 5h window reached 95%; the warning and the
  after-reset ping both delivered to real sessions, zero manual steps.
- Steering works (D7); the periodic check fires with no turns anywhere; dedup
  survives hot-reloads; MCP at 99% with coding at 5% warns nothing.
- Installs verified from git and from npm in isolated sandboxes: a warm RPC
  returns the full plugin config from the installed package.
- 64/64 tests, typecheck clean, CI green, Release v0.1.0 shipped through the
  pipeline.

## Known limitations (accepted)

- A same-cycle re-warn after re-arm is absorbed as a duplicate — the session is
  still paused in that scenario, so nothing is lost.
- Sessions whose synthetic delivery failed miss that cycle's warning and ping.
- The first request to a cold location answers `rpc.unavailable` (plugins register
  asynchronously); retry — documented behavior in peer plugins too.

## Recipes and gotchas

- **Sandboxed testing:** point `XDG_CONFIG_HOME`, `XDG_DATA_HOME`,
  `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `XDG_RUNTIME_DIR` at scratch dirs for a
  fully isolated OpenCode. The managed-service port is global: run
  `opencode service set port 49413` in that env first, or `plugin list` and `api`
  collide with the real service on 49374. Stop only the sandbox service.
- **RPC smoke test** (two requests — the first bootstraps the location):
  `opencode api post '/api/rpc/zai.usage/getConfig?location[directory]=<dir>' -d '{"input":{}}'`.
- **Hot reload:** plugin edits reload into the running server; check
  `~/.local/share/opencode/log/opencode.log` for `[zai-usage]` errors.
- **bun through proto:** running bun from `/tmp` can hit a version pin
  (`~/.proto/.prototools`); run it from the repo directory.
- **npm stages brand-new packages:** a `0.0.0-stage` placeholder appears for a few
  minutes before the real version lands. Not an error.
- **Release checklist:** bump `version` in package.json, commit, then
  `git tag vX.Y.Z && git push origin vX.Y.Z`, and `gh run watch` the run.
- **Users get the plugin from npm or git only** — the author's machine loads it
  from the local checkout, so changes reach users through a release.
