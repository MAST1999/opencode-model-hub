# opencode-zai-usage

An [OpenCode](https://opencode.ai) V2 plugin that shows the remaining usage of
your **GLM Coding Plan** (Z.AI) in the TUI sidebar and in the session header
of OpenCode Desktop — but only while the selected model actually comes from
the Z.AI Coding Plan provider.

```
Z.AI Coding Plan
MAX plan · 2m ago · peak 1×
5h      ████████░  86% · 14:32
Weekly  ░░░░░░░░░   1% · Nov 29 09:00
MCP     ░░░░░░░░░   2% · Dec 01 03:00
```

The bar and percentage show how much of each window you have **used**; the
line turns yellow above 50% used and red above 75%.


## Model Hub

Alongside the Z.AI widget above (kept intact), the plugin now renders a
**Model Hub** dashboard in both the TUI sidebar and the OpenCode Desktop
session header, covering every connected subscription:

| Subscription | Source | Windows |
| --- | --- | --- |
| Z.AI Coding Plan | Z.AI monitor quota API (existing key resolution unchanged) | 5h, weekly, monthly and MCP (monthly and MCP are display only) |
| OpenCode Go | OpenCode's supported `GET /api/experimental/usage/limits` | rolling 5h, weekly, monthly (monthly matters) |
| ChatGPT / Codex | Official local `codex app-server` stdio JSONL (`initialize` → `initialized` → `account/rateLimits/read`) | 5h (300 min) and weekly (10080 min) windows from `rateLimitsByLimitId.codex` or `rateLimits`; only sanitized quota fields, no account IDs or credential files |
| Gemini | Reserved adapter on the same supported integration | unavailable until a supported quota API exists |

The dashboard draws **two rings per subscription — outer weekly remaining,
inner 5h/rolling remaining — with a pace marker** (`↑` ahead of elapsed time,
`↓` under, `→` even, `✕` limited) and **names below**. Hover shows details
(remaining percentages, recent and sustainable burn rates, projected
exhaustion with rolling-window uncertainty, and reset times). An unavailable
or failed subscription is shown as unavailable and is **never assumed
healthy**; a failed refresh keeps the last good reading marked stale.

The dashboard is keyboard accessible via `Ctrl+Alt+u` in the TUI or
`Mod+Shift+u` in Desktop, and via the command palette / `/model-hub` — a
distinct name that avoids the host's native `/usage` command. Legacy widgets
(`/zai-usage` and the Z.AI header item) remain until the replacement is
proven.

### Agent tools and separate model routing config

Three advisory agent tools read the same shared, cached snapshot:

- `usage_snapshot` — fresh (`force` defaults to `true`) quota snapshot over
  all subscriptions, with pace, rates and projections.
- `model_catalog` — configured models, strengths, costs, variants, groups and
  per-agent ordered preferences, validated against the live model catalog
  when available.
- `model_recommendations` — ordered models for an `agent`, `capability`,
  `complexity`, `priority`, `group` or `model`, with reasons, alternatives,
  discouraged models and budget-policy context. **Advisory only**: manual
  overrides always win. Unmapped or failed subscriptions are never assumed
  healthy.

Routing lives in `~/.config/opencode/model-routing.jsonc` (loaded by
default); this repo ships `model-routing.example.jsonc`. It keeps `opencode.jsonc`
clean: models define `providerSubscriptions`, `modelSubscriptions` overrides,
`strengths`, `cost` and `variants`; `groups` defines `cheap-strong`,
`strong-thinking`, `3d` and `quality`; `agents` lists ordered `models` and
`groups` for `explore`, `general`, `review` and `orchestrator`. No subscription
is preferred: ranking uses ordinary agent preference, capability and cost, with
real availability safeguards only. See
`~/.config/opencode/MODEL_BUDGET.md` for freshness and model-choice guidance,
including `deepseek-v4.1-flash#low` (not the fast variant). Astra uses three
effort variants: `#low` for simple scoped tasks, `#medium` for ordinary
planning/review/3D, and `#high` for complex reasoning, deep review and complex
spatial work; selecting `openai/gpt-6.3-astra` without a variant picks the
matching effort, while an explicit `#variant` override always wins.

To adopt the recommended setup, copy the public example and adjust it freely:

```sh
mkdir -p ~/.config/opencode
cp model-routing.example.jsonc ~/.config/opencode/model-routing.jsonc
```

Go quota uses the OpenCode Go subscription (`/api/experimental/usage/limits`);
ChatGPT/Codex quota uses the official local `codex app-server` after
`codex login` (ChatGPT). No provider credentials are copied into the routing
config.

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

## OpenCode Desktop

Requires **OpenCode Desktop 2.6 or later** (the native app). Desktop 2.5 and
earlier show no Desktop item for this plugin; the TUI widget and the
warnings are unaffected there.

**The enable card.** The first time Desktop loads the plugin it asks:
*Enable plugin "Z.AI Coding Plan usage"? — requests the capabilities below —
Send actions and mutations to OpenCode servers (`server-write`).* That is
the app's gate for every call a plugin's window makes to a server plugin's
RPC, read or write, and this window only ever calls this plugin's own usage
RPC. Nothing else in the plugin asks for a capability. The answer is kept
per file, so an update asks once more.

In OpenCode Desktop the usage is one compact item in the **session
header** — the row that carries the session's title, beside the app's own
context indicator:

```
◔ 5h 86% used · 14:32
```

- **What it shows** — the coding window with the least headroom (the highest
  percent used among the 5h and weekly windows), labeled with its window and
  its reset time in the system's local timezone. Its ring and percentage are
  green while at least half the window is left, yellow down to a quarter, red
  below. When the title needs the room it shrinks to the percent alone
  (`◔ 86%`); the pointer resting on it shows what it left out.
- **Click for everything** — a popover under the item lists every window with
  a bar, the percent used and its reset time, plus the plan level, the age of
  the reading, the peak status and a **Refresh** button:

  ```
  Z.AI Coding Plan
  MAX plan · 2m ago · off-peak 0.5×
  5h       ████████░  86% used   resets 14:32
  Weekly   ████░░░░░  41% used   resets Tue 09:00
  MCP      ██░░░░░░░  23% used   resets Dec 15 03:00
  ```

  A refresh that fails keeps the last reading on screen; the popover then
  says so and offers **Retry**. Escape, a click elsewhere or **Close** puts
  it away.
- **The same rule as the TUI** — it shows only while the selected model comes
  from the Z.AI provider (`providerIDs` below). Switching the session to
  another model hides it.
- **Narrow windows** — under 768 px wide the app has no session header. There
  the same reading is a pill above the prompt box (`◔ 5h 86% used · 14:32`),
  with the same details on click.
- **Stays current** — after every finished turn, whenever another window
  refreshes, every 5 minutes while it is on screen, and on its own once a
  window's reset time has passed. Quota warnings arrive as Desktop toasts.
  The clock and the date follow the app's own format (the TUI always writes
  24-hour `HH:MM`); weekday names are English.
- **The switch** — Settings → Extensions → Plugins lists the plugin with
  **Reload** and a switch that turns off only its Desktop part; the TUI
  widget and the warnings keep running.
- **Listed in `cli.json` only?** The desktop app reads plugins from
  `opencode.json(c)` alone. A plugin that is only in `cli.json` (TUI only)
  needs an entry in `opencode.json(c)` before its Desktop part appears.

## Quota warnings

Ahead-of-pace warnings are advisory, subscription-neutral notices: when a
binding window is spending faster than elapsed time (`ahead of pace`), limited,
fully exhausted or projected to run out before its reset, active sessions in
this location receive one short message so each session can adjust its own
work. They never automatically demote, block or switch models.

- **Who gets warned** — sessions in this project directory with work in flight
  (mid-run, or a parent coordinating a running subagent). Idle sessions are
  never written to or woken.
- **What is watched** — fresh, binding coding windows of every connected
  subscription. MCP and Z.AI monthly display-only windows never warn; stale
  readings never warn. Go monthly is a binding window.
- **Dedup** — one notice per (session, subscription, window, reset cycle),
  persisted in plugin storage; the same cycle never repeats, and a reset lets
  the next cycle warn again.
- **Legacy fixed-percentage warnings** (40/60/90 bands) are off by default so
  they cannot conflict with pace-based notices. They remain available only if
  explicitly enabled with `warnEnabled: true` in plugin options.

## Agent tool

Agents in this project can ask for the quota themselves: the server part
registers a `zai_usage` tool that answers from the same snapshot the widget
shows.

- `zai_usage` reads the cached snapshot (refreshed after every turn, at most
  once a minute); pass `{"force": true}` to fetch a fresh reading.
- The answer lists every window with the percent used and left (plus
  absolute units when the API reports them), its reset time, the plan level,
  how old the reading is and the peak pricing.
- It is read-only: it starts no session and spends no quota by itself.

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
    // Legacy fixed-percentage warnings are off by default; ahead-of-pace
    // advisory notices cover all subscriptions instead.
    "warnEnabled": false,
    // How recent a session's activity must be to count as active (also
    // gates model-less sessions). Default 600000 (10 min).
    "warnActiveWindowMs": 600000,
    // The only way the plugin wakes an idle session. Idle sessions active
    // within this window are woken (resume: true) when warned; other idle
    // sessions are owed the notice and read it when they next start a run.
    // Default 0: never wakes. A parent with a running subagent is woken
    // regardless; nobody is woken for a reset.
    "warnWakeWindowMs": 0,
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
  toast a one-line summary of every window. In both the TUI and OpenCode
  Desktop.

### Debug: force a warning

The `simulate` RPC method runs the full warning pipeline against a fake
snapshot (no fetch, the widget is unaffected) and delivers **real**
synthetic messages — restrict it to a throwaway session when testing:

```sh
opencode api post '/api/rpc/zai.usage/simulate?location[directory]=/tmp/scratch' \
  -d '{"input":{"usedPercent":97,"resetInMs":7200000,"clearState":true,
                 "targetSessionIDs":["ses_xxx"]}}'
```

Follow with a second call using `usedPercent: 3` and a later `resetAt` than
before to see the after-reset ping, or the same call again to confirm dedup
(no new messages). The reply lists every action taken, the sessions told now
(`warned`, `restored`) and the idle ones `held` for their next run (with the
`notice` owed, `"warning"` or `"restore"`), plus any delivery failures;
each `warned` and `restored` entry carries `working` (the session had work
in flight when warned) and `resume` (the message started a run in the
session: a parent with a running subagent, or a forced wake). Nobody is
woken for a reset: a session running then is told, every other is held. A
held session gets its notice when it next starts a run — send it a prompt
to see that.
Input fields: `usedPercent` (coding window, default 97), `mcpUsedPercent`
(MCP window, default 4 — never warns), `resetAt`/`resetInMs` (the cycle;
`resetInMs` counts from each call's own `now`, so pass `resetAt` to stay in
one cycle across calls), `targetSessionIDs` (restrict delivery), `clearState`
(reset the dedup state first), `resume` (a test tool for throwaway
sessions: `true` forces a wake for every session with nothing in flight,
idle ones included, instead of holding them; `false` holds every idle
session and wakes nothing that is not running anything). A session in a run
of its own is steered and a parent with a running subagent is woken,
whatever `resume` says.

## Layout

- `index.ts` — server part: key/URL resolution, fetching, caching,
  post-turn refresh, the quota-warning pipeline (targets, delivery,
  state), the periodic check, `zai.usage` RPC, and the `zai_usage` agent
  tool.
- `tui.tsx` — TUI part: provider-gated `sidebar.footer` widget, warning
  toasts, commands.
- `rpc.ts` — shared JSON-Schema RPC contract (snapshot, config,
  simulate, `updated`/`warning` events).
- `usage.ts` — pure response parsing, local-timezone formatting, and
  the quota-warning logic (threshold evaluation, dedup/hysteresis state
  machine, reset detection, target classification, held notices and what
  a starting run is still owed, message copy). The TUI and Desktop parts
  share its widget gate (`matchesWidgetProvider`).
- `gui/` — Desktop part (OpenCode Desktop 2.6 and later): `plugin.toml`,
  the manifest of the plugin's window half, and `init.js`, built ahead from
  `gui/src/` — the provider-gated session header item with its popover, the
  composer pill of the narrow layout, the command and warning toasts.
  OpenCode Desktop loads `./gui-experimental`, which `package.json` points
  at the manifest. The build is committed, and CI rebuilds it and fails if
  it drifted from `gui/src`.

## Development

```sh
bun install
bun run typecheck
bun test
```

`test/usage.test.ts` covers parsing, formatting, the compact indicator's
window and the widget gate; `test/warn.test.ts` the warning state machine,
targets, held notices, and copy.

The Desktop part is built with [esbuild](https://esbuild.github.io) (a dev
dependency), because OpenCode Desktop's window runs plain CommonJS and
compiles no TypeScript:

```sh
bun run build:gui   # gui/src → gui/init.js (about 25 kB)
bun run check:gui   # rebuild and compare byte for byte; validate plugin.toml
                    # against its schema and the package wiring; load the
                    # entry the way the app does; type-check gui/src
```

Rebuild after any change to `gui/src`, `usage.ts` or `rpc.ts` — the file
inlines what it imports from the last two — and commit it with them. The
build is reproducible from the lockfile, so CI can compare byte for byte.
Vite and tsdown were tried first, at the author's request; their output does
not load in the app ([DECISIONS.md](DECISIONS.md), D20). To see a change in
an open Desktop window, reload the plugin from Settings → Extensions →
Plugins.

Decisions, rationale, and maintainer recipes (sandbox testing, release
checklist) live in [DECISIONS.md](DECISIONS.md); `AGENTS.md` carries the
invariants for agent sessions working in this repo.

## Releasing

Releases are tag-driven. Bump `version` in `package.json` **and in
`gui/plugin.toml`** (`check:gui` fails when they differ), commit, then:

```sh
git tag vX.Y.Z
git push origin main --tags
```

The Release workflow runs the full test suite (including the Desktop part's
freshness, manifest and type checks), checks the tag against `package.json`,
packs and smoke-tests the tarball (the manifest must pass its schema, and
the built entry must load the way the desktop app's window loads it),
publishes to npm via
[trusted publishing](https://docs.npmjs.com/publish-packages/using-trusted-publishing/)
(no stored token), and creates the GitHub Release with the tarball attached.
## License

[MIT](LICENSE) © 2026 Muhammad Amin Saffari Taheri
