# OpenCode Model Hub

An [OpenCode](https://opencode.ai) V2 plugin that shows a **Model Hub**
indicator in the TUI sidebar and in the OpenCode Desktop session header,
covering every connected subscription in the expanded Hub. The compact
indicator follows the active chat model's subscription (provider metadata
plus an optional configured mapping) and falls back to a neutral **Model Hub**
indicator when the model is unmapped, excluded or has no usable reading —
never another family's quota.

The bars, rings and percentages show how much of each window is **used** (or
remaining in compact rings); low headroom turns yellow, then red. When a
subscription's weekly window is exhausted, its five-hour value and inner ring
are hidden while weekly status and reset stay in the detail; a genuinely
unreported five-hour window is shown as unavailable instead.

## Model Hub

The plugin renders a consolidated **Model Hub** dashboard in both the TUI
sidebar and the OpenCode Desktop session header, covering every connected
subscription:

| Subscription | Source | Windows |
| --- | --- | --- |
| Z.AI Coding Plan | Z.AI monitor quota API (existing key resolution unchanged) | 5h, weekly, monthly and MCP (monthly and MCP are display only) |
| OpenCode Go | OpenCode's supported `GET /api/experimental/usage/limits` | rolling 5h, weekly, monthly (monthly matters) |
| ChatGPT / Codex | Official local `codex app-server` stdio JSONL (`initialize` → `initialized` → `account/rateLimits/read`) | 5h (300 min) and weekly (10080 min) windows from `rateLimitsByLimitId.codex` or `rateLimits`; only sanitized quota fields (including allowlisted `planType` and window applicability), no account IDs, limit names or credential files. Some Pro Codex quotas may be weekly-only. Codex does not explicitly confirm applicability, so an omitted five-hour window is shown as not reported (`notReported: ["5h"]`), never as exhausted or 100% left. Routing keeps the reading incomplete. |
| Gemini | Reserved adapter on the same supported integration | unavailable until a supported quota API exists |
| Claude | Opt-in Claude Code `statusLine` JSON bridge (official `rate_limits.five_hour` / `rate_limits.seven_day`: `used_percentage`, `resets_at`) | 5h and weekly; only read for folders with `claudeUsage: true` whose effective policy allows `claude-agent` |

The dashboard draws **two rings per subscription — outer weekly remaining,
inner 5h/rolling remaining — with a pace marker** (`↑` ahead of elapsed time,
`↓` under, `→` even, `✕` limited) and **names below**. When the weekly
window is zero or hard-limited, that subscription's 5h value and inner ring
are suppressed (a blank cell, not the `—` used for a genuinely unreported
window); weekly status and its reset countdown remain in the detail. Hover shows details
(remaining percentages, recent and sustainable burn rates, projected
exhaustion with rolling-window uncertainty, and reset times). An unavailable
or failed subscription is shown as unavailable and is **never assumed
healthy**; a failed refresh keeps the last good reading marked stale.

`/model-hub` (TUI `Ctrl+Alt+u`, Desktop `Mod+Shift+u`, palette) refreshes usage and shows a summary toast — it does **not** open a dashboard dialog or panel; the dashboard itself stays in the TUI sidebar and Desktop session header. `/model-hub` is a distinct name that avoids the host's native `/usage` command. The old `/zai-usage` slash/palette command/alias was removed, and the redundant legacy Z.AI header and TUI widget UI were consolidated into the Model Hub; the backend `zai_usage` tool, `getUsage` RPC, storage and warning pipeline remain intact for compatibility.

### Agent tools and separate model routing config

**Usage-first workflow — before EVERY delegation or worker launch**
(including a single small task, parallel batches, retries, follow-ups,
continuations, and inherited/default agent selections): take a fresh usage
reading — run `/model-hub` from the TUI/Desktop or, as an agent, call a fresh
`usage_snapshot` (the tool equivalent) — then call `model_recommendations`
(with `model_catalog` as needed) for each intended agent/task and pass the
chosen eligible `model` explicitly when it differs from the default. Choose
from that real current usage, task capabilities, effective workspace policies
and peak status. **Never assign a model whose subscription is exhausted or
limited, or whose reading is missing, stale, incomplete or unavailable**
(unknown is not healthy), and never let an agent default or inherited session
model bypass this check. Never rely on stale numbers from an earlier round.
Preserve explicit user `model` choices and workspace restrictions (for example
Claude-only folders); no automatic switching is allowed.

**Model choice guidance (provider-neutral, advisory):**

- **Implementation:** prefer a capable lower-cost model first — cheap/Flash-tier
  implementation models (for example DeepSeek Flash, HY Flash, or an eligible
  cheap Z.AI model when available and healthy), then have the result reviewed
  by a stronger review-capable model when policy and budget allow.
- **Strong review/precision:** reserve strongest models for complex precision,
  3D work, important work and independent review (for example GPT Sol for
  review when available and allowed).
- **Orchestrator:** normally a cheap capable coordinator that delegates
  implementation/research/review to eligible workers, relays questions/reports
  and verifies results; it should not do too much substantive work itself. For
  genuinely complicated multi-step work it may consult a stronger eligible
  model for advice/a checklist, then delegate. Never delegate recursively.
- Ranking uses ordinary agent preferences, groups, capability, cost metadata
  and configured peak schedules — never a provider priority or hardcoded model
  requirement. Explicit overrides, permissions and workspace restrictions win.

Four Model Hub tools are available to agents:

- `model_routing_setup` — read-only guide and starter from enabled live
  models allowed in the current workspace; discovers available models and
  proposes a starter `model-routing.jsonc`. Always shows/asks for explicit
  approval before writing, merges only missing entries, and preserves existing
  configs/comments/restrictions. No eligible catalog means no proposal.

- `usage_snapshot` — fresh (`force` defaults to `true`) quota snapshot over
  all subscriptions, with pace, rates and projections. ChatGPT/Codex JSON
  includes `windowApplicability` (`planType`, `notApplicable`, `notReported`,
  `basis`), and text includes a `Window applicability:` line when an expected
  window is omitted: a weekly-only plan such as some Pro Codex quotas may have
  no applicable 5h limit (never assume 5h is exhausted or 100% left), while an
  unconfirmed omission stays not-reported and incomplete for routing.
- `model_catalog` — configured models, strengths, costs, variants, groups and
  per-agent ordered preferences, validated against the live model catalog
  when available.
- `model_recommendations` — ordered models for an `agent`, `capability`,
  `complexity`, `priority`, `group` or `model`, with reasons, alternatives,
  discouraged models and budget-policy context. **Advisory only**: manual
  overrides always win. Unmapped or failed subscriptions are never assumed
  healthy.

#### Bundled orchestrator agent

The server appends advisory guidance to root session requests through
`ctx.session.hook("context", …)`, not to child sessions or the orchestrator.
It suggests one reusable handoff for substantial work and the usage-first
workflow above. Direct requests and workspace instructions take precedence.
It neither launches agents nor selects models, changes permissions, or
edits prompts on disk. Set `mainGuidance: false` to omit this context;
`orchestratorAgent: false` disables registration and the handoff suggestion.

The plugin registers a portable `orchestrator` subagent using OpenCode v2's
supported server agent transform (`ctx.agent.transform` + `editor.update`).
It is created only when no agent with ID `orchestrator` already exists in the
effective configuration — a user file such as
`~/.config/opencode/agents/orchestrator.md` or a project
`.opencode/agents/orchestrator.md`, or an `agents.orchestrator` config entry,
always wins and is left byte-for-byte untouched. Other agents are never
modified.

The bundled definition is a coordinator: mode `subagent`, description for
coordinating end-to-end work, and two narrow deny rules appended after
OpenCode's default permissions — `question:*` and
`subagent:orchestrator` (no recursive orchestrator). Its portable prompt
makes the orchestrator a cheap capable coordinator that plans briefly,
delegates implementation/research/review to eligible workers, consults a
stronger eligible model only for genuinely complicated multi-step work, and
verifies reports instead of doing substantive work itself; it requires fresh
usage + eligible recommendations before every delegation. It sets no model, no
hardcoded paths, model IDs or global files, and points workers at whatever
workspace guidance, model-budget rules, policies, tools and agents exist. If a
named tool or agent is absent, the prompt falls back to the closest available
capability or reports the gap. A subagent inherits its provider/model policy
from the effective workspace configuration.

**Pre-dispatch guard (actual exhaustion only):** when enabled (plugin option
`dispatchGuard`, default `true`), the plugin registers OpenCode's supported
`tool.hook("execute.before")` and rejects a direct `subagent` tool call when
the resolved target model (explicit `model`, target agent default, or parent
session model for a new child; explicit or child/agent model for a
continuation) maps to a fresh, non-stale, complete subscription reading whose
binding window is `limited` or fully exhausted. It never blocks pace-only or
projected warnings, unknown/stale/incomplete/unavailable readings, non-subagent
tools, or switches models automatically; the rejection names the window, reset
time and next step. Explicit user choices and workspace policies still win over
advisory ranking, but an actually exhausted/limited model cannot be dispatched
to a subagent. **Limit:** Code Mode's `agent()`/`agent.start()` resolve
models inside the server without passing through tool `execute.before`; there
is no supported rejection hook there, so those calls rely on the guidance.
No service/provider settings are changed.

Direct registration needs no files or install step: it is visible wherever the
plugin loads, including nested workspace locations. To opt out, set
`"orchestratorAgent": false` in the plugin options. Existing deployments
that keep their own orchestrator markdown file keep using it; the bundled
definition is the portable fallback for clean environments.

Routing lives in `~/.config/opencode/model-routing.jsonc` (loaded by
default); this repo ships `model-routing.example.jsonc`. It keeps `opencode.jsonc`
clean: models define `providerSubscriptions`, `modelSubscriptions` overrides,
`strengths`, `cost` and `variants`; `groups` defines `cheap-strong`,
`strong-thinking`, `3d` and `quality`; `agents` lists ordered `models` and
`groups` for `explore`, `general`, `review` and `orchestrator`. No subscription
is preferred: ranking uses ordinary agent preference, capability, cost and
configured peak schedules (preferring eligible non-peak models on peak), with
real availability safeguards only; peak never makes a candidate ineligible on
its own. Implementation and delegating-orchestrator tasks prefer capable
lower-cost models by ordinary cost metadata; review/precision stays
strong-model oriented (e.g. GPT Sol when configured). The bundled example
orders `general` cheap-first (DeepSeek Flash, HY Flash, eligible cheap Z.AI),
`review` with stronger review models (GPT Sol example + ZAI/Astra), and
`orchestrator` with a cheap capable coordinator that delegates. No separate
budget file is required. The bundled example is a read-only fallback, not a
list of subscriptions you necessarily have.

Ask your main agent: **“Run model_routing_setup here. Show the proposed
model-routing.jsonc diff and wait for approval.”** Confirm model order,
funding and scope. Preserve any existing JSONC comments, restrictions and
mappings. After an approved merge, check `model_catalog` for errors, then
run a fresh `usage_snapshot` and `model_recommendations` for `orchestrator`.

#### Folder-local rules and OpenCode policies

A folder can add or override routing rules with
`<folder>/.opencode/model-routing.jsonc`. For each tool call the plugin uses
the **actual session/request working directory** (falling back to the plugin
location), finds that file in every ancestor from the filesystem root down to
that directory, and layers them after `~/.config/opencode/model-routing.jsonc`.
Nested repositories inherit outer folder rules; sibling folders never see each
other's rules, and nothing is cached across session directories.

The merge is deterministic:

- `models`: each provider/model entry shallow-merges; later fields win.
- `groups`: a later layer replaces that group's list.
- `agents`: a later layer replaces only the fields it specifies (`models`
  and/or `groups`).
- `restrictions`: layers only tighten — `allowProviders`/`allowModels`
  lists intersect across layers, `denyProviders`/`denyModels` union, and an
  invalid restrictions block (or unreadable local rules file) **fails closed**
  (no provider or model is allowed).

See `model-routing.local.example.jsonc` for a folder rule template. For
example, a work folder that should only use Claude:

```jsonc
{
  "version": 1,
  "restrictions": { "allowProviders": ["claude-agent"] },
  "models": {
    "claude-agent/opus#medium": { "quota": "unknown", "cost": "premium", "strengths": ["review"] }
  },
  "agents": {
    "review": { "models": ["claude-agent/opus#medium"], "groups": [] }
  }
}
```

`quota: "unknown"` marks a model with no usage adapter (such as
`claude-agent`) as usable when policy allows it, with headroom explicitly
unknown rather than treated as healthy. A model with no subscription mapping
and without `quota: "unknown"` is still never assumed healthy.

Recommendations and catalog output also honour the effective OpenCode policy
for that directory: `policies` with `provider.use` (last matching statement
wins; broader configuration overrides narrower, so a project allow cannot lift
a global deny), legacy `enabled_providers`/`disabled_providers`, disabled
models in `providers`, and the live model/agent catalog. Agent `model`
fields are defaults/preferences, not hard restrictions. Routing allowlists
never broaden OpenCode's native policy: the effective set is their
intersection, so a folder allowlist cannot re-enable a provider OpenCode
denies. If an explicitly requested model is blocked, recommendations return
none and alternatives stay inside the allowed providers/models. On a
restricted path, excluded subscriptions are not queried at all; their entries
report `excluded by effective policy` without touching their quota adapters.
Ahead-of-pace notices remain advisory, and this plugin cannot replace
OpenCode's own enforcement — put matching `provider.use` statements in the
folder's `opencode.jsonc` for that. Provider IDs identify providers, not
accounts: selecting `claude-agent` does not pin which Claude login is active,
so native policy must be paired with using the work account.

For example, in a Claude-only workspace, set `.opencode/model-routing.jsonc`
to allow only `claude-agent` with explicitly unknown quota. In the workspace's
`opencode.jsonc`, deny `*` then allow `claude-agent` with native
`provider.use` policies. Nested repositories inherit both.

#### Claude usage (opt-in statusLine bridge)

Claude Code 2.1.357 has no scriptable `usage` CLI command; `/usage` is
interactive only and `-p` prompts are billable, so Model Hub does not run
Claude prompts. Instead it uses Claude Code's documented local `statusLine`
JSON contract, which exposes `rate_limits.five_hour` and
`rate_limits.seven_day` with `used_percentage` and `resets_at` (Unix epoch
seconds) after the first API response on subscription plans. No credentials,
keychain, tokens, transcripts, prompts, private auth endpoints or workspace
paths are read or stored.

The bridge is **explicitly opt-in in two independent places**, never
automatic:

1. **Folder opt-in:** add `"claudeUsage": true` to the folder's
   `.opencode/model-routing.jsonc` (or global routing config), and map the
   Claude models with `"providerSubscriptions": ["claude"]` plus
   `"quota": "unknown"` for fallback. The adapter reads nothing unless the
   folder is opted in **and** effective OpenCode policy allows
   `claude-agent`. A restricted folder that excludes `claude-agent` (or a
   sibling without the flag) never reads Claude state. See
   `model-routing.local.example.jsonc`.
2. **Claude Code statusLine opt-in:** configure your own Claude Code
   `settings.json` to run the shipped bridge; the plugin never edits Claude
   settings or wraps an existing statusLine silently. With no existing status
   line:

   ```jsonc
   {
     "statusLine": {
       "type": "command",
       "command": "bun /absolute/path/to/opencode-zai-usage-guard/claude-statusline.ts"
     }
   }
   ```

   To preserve an existing status line while capturing quota, wrap it
   explicitly with `--forward` (the existing command receives the same
   statusLine stdin and its output is passed through unchanged):

   ```jsonc
   {
     "statusLine": {
       "type": "command",
       "command": "bun /absolute/path/to/opencode-zai-usage-guard/claude-statusline.ts --forward '~/.claude/statusline.sh'"
     }
   }
   ```

   The forward command can also come from
   `ZAI_USAGE_CLAUDE_STATUSLINE_FORWARD`. On failure, the bridge prints its
   compact quota line instead of breaking the status line. A package `bin`
   entry `zai-usage-claude-statusline` is also provided for installs that
   expose package bins.

The bridge reads statusLine JSON from stdin, extracts only
`rate_limits.five_hour` / `rate_limits.seven_day` `used_percentage` and
`resets_at`, records its own wall-clock capture time, and atomically writes
an owner-only (`0600`) state file at
`$XDG_STATE_HOME/opencode/zai-usage/claude-usage.json` (default
`~/.local/state/opencode/zai-usage/claude-usage.json`). It prints a compact
`Claude 5h 23% used · 7d 41% used` line when not forwarding, never logs
stdin or sensitive fields, and never touches Claude settings. Malformed or
window-less input leaves the previous state untouched.

Freshness is 15 minutes. Healthy full readings give Claude models real
headroom and appear as a compact **Claude** card/pill with hover details in
TUI and Desktop. Missing, stale, expired or partial readings do **not** block
Claude models marked `"quota": "unknown"`: they fall back to explicit
unknown quota (usability without assuming health), matching the existing
unknown-quota behavior. A fresh window reported as limited or fully exhausted
does block the model. Claude has its own cache/backoff state per directory,
and excluded paths do not query or reuse another path's reading.

Limitations: the statusLine fields are only present for supported Claude
subscription sessions after a model response, and are absent for API-key or
some gateway setups. The provider ID `claude-agent` does not pin a Claude
account; the reading reflects whichever Claude login ran the session. Live
end-to-end verification requires the user to opt in to the statusLine command
in their own Claude settings; the bridge itself is verified with synthetic
sanitized statusLine input and isolated plugin runs.

#### Peak usage schedules and time-dependent rates

Peak handling is **per-model or per-provider configuration**, not a universal
rate. Configure it in `~/.config/opencode/model-routing.jsonc` (or a folder
`.opencode/model-routing.jsonc`) under top-level `peak` and/or per model:

```jsonc
{
  "peak": {
    "nearPeakMinutes": 30,                 // default near-peak warning window
    "providers": {                         // optional provider defaults
      "zai-coding-plan": {
        "timezone": "Asia/Singapore",      // IANA timezone
        "days": [1, 2, 3, 4, 5],           // ISO weekdays, Mon-Fri
        "start": "14:00",
        "end": "18:00",
        "offPeakRate": 0.5,                // multiplier vs standard credit rate
        "peakRate": 1,
        "nearPeakMinutes": 30,             // optional per-schedule override
        "plan": "Z.AI GLM Coding Plan credits-based (current)",
        "source": "https://docs.z.ai/devpack/overview"
      }
    }
  },
  "models": {
    "zai-coding-plan/glm-5.4#high": {
      // A model can override any schedule fields field-by-field, or "peak": false to disable.
      "peak": { "offPeakRate": 0.5, "peakRate": 1 }
    }
  }
}
```

Layers inherit and override deterministically (global base, then ancestor
folder rules outer → inner; peak provider/model fields merge field-by-field,
later scalar values win; `"peak": false` disables a model schedule). A missing
or invalid schedule is **unknown**, never treated as confirmed off-peak. The
ratio used for effective capacity is `peakRate / offPeakRate`; the model's
configured standard cost multiplier is separate from the time-of-day ratio.
No schedule is applied to a model/provider unless configured.

What the calculation does:

- **Never re-charges metered usage.** Observed `usedPercent`/`remainingPercent`,
  recent/historical burn rates and the baseline `projectedExhaustAt` stay as
  the provider reported/observed.
- Adds `effectiveRemainingPercent`, `peakMultiplier` and
  `peakAdjustedProjectedExhaustAt` per window. Effective remaining capacity is
  `remainingPercent / current multiplier` (peak 2× means half the off-peak
  work capacity). The peak-adjusted projection simulates future schedule
  boundaries using the observed burn rate, scaled by the upcoming multiplier,
  stopped at the window reset; it is an estimate, distinct from the baseline
  projection.
- Recommendations prefer suitable eligible non-peak models on a confirmed
  peak (larger penalties for larger multipliers), while preserving explicit
  model requests, workspace provider/model restrictions, and limited or
  exhausted quotas. Near-peak is advisory: it warns with time to change and
  multiplier without re-ranking an off-peak preference. Unknown schedules are
  not penalized or called off-peak.
- `usage_snapshot` text/JSON and Model Hub show peak/soon status, multiplier,
  next change, effective capacity, and actionable advice; compact TUI/Desktop
  cards/pills show `peak` / `peak soon` / `peak varies` badges with hover
  details. Mixed model schedules are listed per model rather than collapsed;
  advisories are deduplicated.

**Official source review (checked 2026-12-27):**

| Provider / subscription | Verdict | Official source(s) |
| --- | --- | --- |
| **Z.AI GLM Coding Plan — current credits-based** (Lite/Pro/Max/Team) | **Confirmed recurring peak:** Mon–Fri 14:00–18:00 Asia/Singapore (UTC+8); weekends off-peak all day. Off-peak is 50% of standard credit rate, so peak is 1× standard vs 0.5× off-peak (**2× off-peak burn**). Current plans support GLM-5.4, GLM-5.3, GLM-5.3-Flash; each has distinct standard token multipliers, so configure schedules per model (the ratio is 2× for these current models, but model standard multipliers are not interchangeable). | https://docs.z.ai/devpack/overview ; https://docs.z.ai/devpack/teamplan (retrieved 2026-12-27) |
| **Z.AI legacy plans** (Legacy Plan V1/V2, legacy Team until billing cycle end) | **Confirmed different per-model rates:** same peak window (Mon–Fri 14:00–18:00 UTC+8). Legacy Plan V2/Team reference rates: GLM-5.4 0.67× off-peak / 2× peak (≈2.99× off-peak), GLM-5.3 1× / 3× (3×), GLM-5.3-Flash 0.2× / 0.6× (3×). Existing subscriptions keep their calculation until the billing cycle ends; do not apply one rate to all models or assume the credits-plan rate for legacy accounts. Override model `peak` fields in local routing config if on a legacy plan. | https://docs.z.ai/devpack/notice/usage-revision (published 2026-07-30; retrieved 2026-12-27) |
| **Z.AI limited-time offer (not recurring peak)** | GLM-5.3-Flash listed at 50% of original quota consumption from 2026-11-24 to 2027-01-31, effectively doubling available quota. Documented as a temporary promo, not encoded as a peak rule; it is all-hours and expires. | https://docs.z.ai/devpack/overview (retrieved 2026-12-27) |
| **OpenCode Go** | **No confirmed recurring time-of-day peak multiplier found.** Limits are rolling 5-hour (20% of monthly allowance), weekly (50%, resets Monday 00:00 UTC), and monthly billing-cycle allowances; switching models shares the allowance, and per-model monthly limits/model costs differ but are not clock-time peaks. Keep unknown for peak purposes. | https://opencode.ai/docs/console/go/ (retrieved 2026-12-27) |
| **ChatGPT / Codex (OpenAI)** | **No confirmed recurring clock-time peak multiplier found.** Official docs describe shared five-hour/weekly limits, credits, and model/speed multipliers (model/settings costs, not time-of-day peak). Unknown for peak purposes; community claims are not official. | https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-shared-usage-limits ; https://help.openai.com/en/articles/12642688-chatgpt-rate-card-for-plus-pro-and-business (retrieved 2026-12-27) |
| **Claude Code / Anthropic** | **No confirmed fixed peak hours/multiplier published.** Pro/Max have five-hour and weekly limits shared across Claude/Claude Code; additional capacity management is dynamic ("may apply to manage capacity"), not a published schedule. Unknown for peak purposes. | https://support.claude.com/en/articles/11145838-about-claude-pro-usage-and-limits ; https://support.claude.com/en/articles/8325606-what-are-the-usage-limits-for-claude (retrieved 2026-12-27) |
| **Gemini / Gemini CLI / Code Assist** | **No confirmed recurring peak schedule.** Official quotas are per-minute and daily request limits, "subject to the availability of the service in times of high demand" — dynamic congestion, not a fixed clock-time multiplier. Unknown for peak purposes. | https://developers.google.com/gemini-code-assist/resources/quotas (retrieved 2026-12-27) |
| **Other mapped subscriptions / providers without a configured schedule** | **Unknown** (not assumed off-peak). Only add a schedule after an official source confirms times, timezone, plan and per-model multipliers. | — |

The shipped `model-routing.example.jsonc` configures Z.AI GLM-5.4 per-model
schedules for the current credits plan; other models/subscriptions are
left without schedules (unknown) unless configured. Promotions, model token
multipliers, API-only pricing and dynamic congestion are deliberately not
encoded as recurring peak rules.

Go quota uses the OpenCode Go subscription (`/api/experimental/usage/limits`);
ChatGPT/Codex quota uses the official local `codex app-server` after
`codex login` (ChatGPT). No provider credentials are copied into the routing
config.

## Install

**Minimal install (exact):** use [OpenCode](https://opencode.ai) V2 (tested
with 2.6.7) and connect the providers you want to track. Only Z.AI readings
require a Z.AI Coding Plan key; Go needs an OpenCode Go subscription; ChatGPT/
Codex needs the official local `codex app-server` after `codex login`; Claude
usage is separate opt-in (below); Gemini reports unavailable until a supported
quota API exists. Then install the plugin:

```sh
opencode plugin add opencode-zai-usage-guard
```

That is all: **no** agent files, AGENTS.md, local instructions, GUI copy or
routing file are required. The package bundles the portable `orchestrator`
fallback (registered only when no override exists), main-agent advisory
guidance and the four Model Hub tools; `model-routing.jsonc` is optional
(`model_routing_setup` proposes one read-only). Allow subagents for handoffs;
nested workers need sufficient host depth (`experimental.subagent_depth`).
**Desktop is separate:** the package includes the GUI part, but OpenCode
Desktop 2.6+ must load the same plugin and you must approve its enable card
(`server-write`) separately; see OpenCode Desktop below. For an unpublished
build, use the absolute path to the installed package directory in
`plugins` as shown below.

The command installs the package from npm and registers it in your global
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
    // "github:MAST1999/opencode-model-hub"         (straight from git)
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

In OpenCode Desktop there is one **Model Hub** indicator in the **session
header** — the row that carries the session's title, beside the app's own
context indicator:

```
◔◑ Weekly 82%
```

- **What it shows** — the active chat model's subscription (`Composer.Model()`
  for the routed session, else the session model; provider metadata maps
  `zai-coding-plan`/`zhipuai-coding-plan`, `opencode-go`, `openai`/`chatgpt`
  and `claude-agent`/`anthropic`, with an optional configured mapping
  overriding it). The two rings show weekly (outer) and 5h (inner) remaining;
  the text names the tightest visible window. When weekly is exhausted the
  inner ring and 5h value are hidden and weekly status is shown; hover keeps
  the weekly status, reset countdown and a “5h hidden while weekly is
  exhausted” note. Unmapped, policy-excluded or unreadable subscriptions show
  a neutral **Model Hub** label instead of another family's quota.
- **Click for everything** — the popover lists **all permitted subscriptions**
  side by side with rings, weekly/5h (and Go monthly) remaining, per-card
  hover details (resets, pace, rates, projections) and unavailable lines. A
  card whose weekly window is exhausted omits its 5h ring and leaves the 5h
  cell blank (not `—`); partial providers show only the windows they
  reported. A refresh that fails keeps the last reading and offers **Retry**.
- **Narrow windows** — under 768 px wide the app has no session header. One
  focused pill above the prompt box follows the active model (or neutral
  **Model Hub**), with the same all-subscription details in its stacked menu.
- **Stays current** — hub refreshes while an indicator is on screen, events
  push updates, every 5 minutes and after resets. Quota warnings arrive as
  Desktop toasts. The clock and date follow the app's own format.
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
  how old the reading is, the peak window status, and (during peak/near-peak) the
  default schedule advice. Legacy widget labels show the window only; exact
  per-model rates live in Model Hub and the routing config.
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
    "warnPeriodicMs": 300000,
    // Register the bundled portable orchestrator subagent when no existing
    // agent with ID "orchestrator" is present. Existing overrides are never
    // touched. Default true; false disables the bundled registration.
    "orchestratorAgent": true,
    "mainGuidance": true,
    // Block direct subagent calls whose resolved model is fresh limited or
    // fully exhausted (never pace-only, unknown or Code Mode agent()).
    "dispatchGuard": true
  }
}
```

## Commands

- `/model-hub` / `Model Hub: dashboard` — refresh usage and show a summary toast
  (TUI `Ctrl+Alt+u`, Desktop `Mod+Shift+u`); it does not open a dashboard
  dialog (the dashboard is the sidebar/header itself). The legacy `/zai-usage`
  refresh command/alias and redundant legacy Z.AI UI surfaces were removed.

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
- `tui.tsx` — TUI part: one `sidebar.footer` Model Hub widget (active-model
  focus line plus every subscription), warning toasts, commands.
- `rpc.ts` — shared JSON-Schema RPC contract (snapshot, config,
  simulate, `updated`/`warning` events).
- `usage.ts` — pure response parsing, local-timezone formatting, and
  the quota-warning logic (threshold evaluation, dedup/hysteresis state
  machine, reset detection, target classification, held notices and what
  a starting run is still owed, message copy). The TUI and Desktop parts
  share its widget gate (`matchesWidgetProvider`).
- `gui/` — Desktop part (OpenCode Desktop 2.6 and later): `plugin.toml`,
  the manifest of the plugin's window half, and `init.js`, built ahead from
  `gui/src/` — one model-following session header indicator with the
  all-subscription popover, the focused composer pill of the narrow layout,
  the command and warning toasts.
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
