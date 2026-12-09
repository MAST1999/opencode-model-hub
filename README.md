# opencode-zai-usage

An [OpenCode](https://opencode.ai) V2 plugin that shows the remaining usage of
your **GLM Coding Plan** (Z.AI) in the TUI sidebar — but only while the
selected model actually comes from the Z.AI Coding Plan provider.

```
Z.AI Coding Plan
MAX plan · 2m ago · peak 1×
5h      ████████░  86% · 14:32
Weekly  ░░░░░░░░░   1% · Nov 29 09:00
MCP     ░░░░░░░░░   2% · Dec 01 03:00
```

The bar and percentage show how much of each window you have **used**; the
line turns yellow above 50% used and red above 75%.

## Install

Requires [OpenCode](https://opencode.ai) **v2** and a GLM Coding Plan (Z.AI)
subscription with its API key connected (`/connect` → Z.AI Coding Plan, or an
environment variable — see [API key resolution](#api-key-resolution) below).

```sh
opencode plugin add opencode-zai-usage-guard
```

One command: installs the package from npm and registers it in your global
OpenCode configuration. Updates and removal work the same way (`opencode
plugin update`, `opencode plugin remove`, `opencode plugin list`).

Prefer manual configuration, a pinned version, or a local checkout? Add it to
`~/.config/opencode/opencode.json` (a project-level `.opencode/opencode.jsonc`
works too):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "opencode-zai-usage-guard",
    // other accepted forms:
    // "opencode-zai-usage-guard@0.1.0"            (pinned)
    // "github:MAST1999/opencode-zai-usage"         (straight from git)
    // "/absolute/path/to/opencode-zai-usage"       (local checkout)
    // { "package": "opencode-zai-usage-guard", "options": { … } }
  ]
}
```
## Quota warnings

When any **coding** window crosses `warnThreshold` (default 95%), the
plugin warns the agents working under this subscription so they can plan,
pause, and continue after the reset:

- **Who gets warned** — sessions in this project directory whose model
  comes from the Z.AI Coding Plan provider. Subagent child sessions are
  skipped: their parent is warned and decides for them. Sessions idle for
  over a day are skipped as stale.
- **How they get it** — a synthetic message (the agent reads it as user
  input, but the transcript shows a short `[zai-usage] quota warning: …`
  label instead of the full text). Sessions active within the last 10
  minutes are woken (`resume: true`) so they acknowledge, pause, and tell
  you; sessions mid-run or stale get the message parked (`resume: false`)
  at zero token cost, to be read at their next model call or next turn.
  The human gets a TUI toast (`Z.AI quota — 5h window 96% used — resets
  16:47`); the sidebar widget's red coloring covers the rest.
- **Dedup** — one warning per window and reset cycle. Usage must drop
  below 90% (or the cycle must roll) before the same window warns again.
  Windows crossing together merge into one message. State persists in
  plugin storage, so restarts and hot-reloads do not re-warn. The human
  sees one toast per crossing server-wide: every project location
  evaluates the same quota, and the first instance to claim the cycle's
  toast key in shared storage emits it.
- **After the reset** — when a warned window's cycle rolls over (or usage
  drops sharply after the scheduled reset time) and is back under the
  threshold, every session that was warned gets a short
  `[zai-usage] Quota restored …` ping (`resume: true`) so paused agents
  continue autonomously — and if another window is still over the
  threshold, the ping says to keep that pause. Skipped when usage is
  already back over the threshold. Pings that fail to deliver are
  retried on later fetches. Windows reporting no reset time have no
  cycle to roll: their recovery signal is the dip below the re-arm
  threshold.
- **When it is checked** — after every finished turn (with the usual
  billing delay), on every forced refresh, and every 5 minutes
  server-side — so crossings caused by other projects still warn this
  location's sessions, and the restore ping fires even while every warned
  session is paused and running no turns.
- MCP windows never trigger the pause-warning, and the plugin never
  interrupts a running session — interruption stays human-only (Esc).

The subline also shows whether the current time falls in Z.AI's **peak
hours** (Mon–Fri 14:00–18:00 UTC+8, independent of this system's timezone):
`peak 1×` (yellow) during peak, `off-peak 0.5×` (green) otherwise, since
off-peak model usage is billed at half the credit rate. It re-evaluates
every 30 s, so it flips on the boundary even when idle.

- Reset times render in the **system's local timezone** (`14:32` today,
  `Tue 14:32` within a week, `Nov 29 14:32` later on).
- The widget refreshes **after every finished agent turn** (the server part
  listens for `session.execution.succeeded`/`failed`, waits a few seconds for
  billing to settle, then re-fetches and pushes an update), every 5 minutes
  while visible, and on **click**.
- The color of each window line reflects headroom: green ≥ 50% left,
  yellow ≥ 25%, red below.

## How it works

The plugin calls Z.AI's monitor endpoint
(`GET https://api.z.ai/api/monitor/usage/quota/limit`, or
`https://open.bigmodel.cn/...` when the provider's baseURL points there).
The endpoint always answers HTTP 200; business status lives in the JSON
body. Window semantics come from `unit`/`number` (`3×5` = 5-hour window,
`6×1` = weekly), `TIME_LIMIT` entries carry the MCP tool allowance. All
parsing is defensive; unknown shapes degrade to empty output, never an error.

### API key resolution

The server part resolves the key the same way opencode does, first match
wins:

1. `apiKey` plugin option
2. `ZAI_API_KEY`, `ZAI_CODING_PLAN_API_KEY`, or `ZHIPU_API_KEY` environment variable
3. the V2 credential store (`~/.local/share/opencode/opencode.db`, read-only,
   active entries only — what opencode itself uses)
4. the legacy `auth.json` mirror
5. `settings.apiKey` of the provider in `opencode.json(c)`

A rejected key invalidates the cache, so a rotated credential is picked up
without a restart. `getConfig` reports which source won (never the key).

## Options

```jsonc
{
  "package": "opencode-zai-usage-guard",
  "options": {
    // Provider IDs that activate the widget (defaults below).
    "providerIDs": ["zai-coding-plan", "zhipuai-coding-plan"],
    // Explicit API key. Normally unnecessary — see resolution order above.
    "apiKey": "…",
    // Override the quota endpoint (defaults by provider baseURL host).
    "quotaURL": "https://api.z.ai/api/monitor/usage/quota/limit",
    // Minimum spacing between real fetches; cached otherwise. Default 60s.
    "minIntervalMs": 60000,
    // Refresh after each finished turn. Default true.
    "refreshAfterTurn": true,
    // Delay after a turn before fetching, so billing settles. Default 4s.
    "refreshDelayMs": 4000,
    // Request timeout. Default 10s.
    "timeoutMs": 10000,
    // Warn agent sessions when a coding window crosses this percent. Default 95.
    "warnThreshold": 95,
    // Sessions active within this window are woken (resume: true) when
    // warned; older ones get the message parked. Default 600000 (10 min).
    "warnActiveWindowMs": 600000,
    // Enable the quota warnings entirely. Default true.
    "warnEnabled": true,
    // Server-side periodic check, so crossings from other projects still
    // warn this location, and resets still ping paused sessions. Default
    // 300000 (5 min); 0 disables.
    "warnPeriodicMs": 300000
  }
}
```

## Commands

- `Z.AI usage: refresh now` (palette) / `/zai-usage` — force a refresh and
  toast a one-line summary of every window.

### Debug: force a warning

The `simulate` RPC method runs the full warning pipeline against a fake
snapshot (no fetch, the widget is unaffected) and delivers **real**
synthetic messages — restrict it to a throwaway session when testing:

```sh
opencode api post '/api/rpc/zai.usage/simulate?location[directory]=/tmp/scratch' \
  -d '{"input":{"usedPercent":97,"resetInMs":7200000,"clearState":true,
                 "targetSessionIDs":["ses_xxx"]}}'
```

Follow with a second call using `usedPercent: 3` and a new `resetAt` to see
the after-reset ping, or the same call again to confirm dedup (no new
messages). The reply lists every action taken and any delivery failures.
Input fields: `usedPercent` (coding window, default 97), `mcpUsedPercent`
(MCP window, default 4 — never warns), `resetAt`/`resetInMs` (the cycle),
`targetSessionIDs` (restrict delivery), `clearState` (reset the dedup
state first), `resume` (override the wake classification for testing).

## Layout

- `index.ts` — server part: key/URL resolution, fetching, caching,
  post-turn refresh, the quota-warning pipeline (targets, delivery,
  state), the periodic check, `zai.usage` RPC.
- `tui.tsx` — TUI part: provider-gated `sidebar.footer` widget, warning
  toasts, commands.
- `rpc.ts` — shared JSON-Schema RPC contract (snapshot, config,
  simulate, `updated`/`warning` events).
- `usage.ts` — pure response parsing, local-timezone formatting, and
  the quota-warning logic (threshold evaluation, dedup/hysteresis state
  machine, reset detection, target classification, message copy).

## Development

```sh
bun install
bun run typecheck
bun test
```

`test/usage.test.ts` covers parsing and formatting; `test/warn.test.ts`
the warning state machine, targets, and copy.

Decisions, rationale, and maintainer recipes (sandbox testing, release
checklist) live in [DECISIONS.md](DECISIONS.md); `AGENTS.md` carries the
invariants for agent sessions working in this repo.

## Releasing

Releases are tag-driven. Bump `version` in `package.json`, commit, then:

```sh
git tag vX.Y.Z
git push origin main --tags
```

The Release workflow runs the full test suite, checks the tag against
`package.json`, packs and smoke-tests the tarball, publishes to npm via
[trusted publishing](https://docs.npmjs.com/publish-packages/using-trusted-publishing/)
(no stored token), and creates the GitHub Release with the tarball attached.
## License

[MIT](LICENSE) © 2026 Muhammad Amin Saffari Taheri
