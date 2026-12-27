# DECISIONS — project memory

Maintainer-side record for `opencode-zai-usage`: what was built, why it works this
way, what was verified, and what is still open. The [README](README.md) is the
user-facing doc; this file is the why behind it, so future work does not have to
rediscover it. Updated: 2026-12-18 (v0.1.0 released; Desktop part rewritten for
OpenCode Desktop 2.6 and later, D20, not yet released).

## Current state

- Repo: https://github.com/MAST1999/opencode-model-hub (public, MIT)
- npm: `opencode-zai-usage-guard` — v0.1.0, `latest`
- Releases: tag `vX.Y.Z` → Release workflow → tests → tag/version check → tarball
  smoke test → npm publish (trusted publishing) → GitHub Release with the tarball
- CI: `bun install --frozen-lockfile`, Desktop part freshness, manifest and types
  (`check:gui`), typecheck, 122 tests
- Plugin id is `zai-usage` (from `Plugin.define`); the npm package name is
  `opencode-zai-usage-guard` — intentionally different, see D14
- Parts: server (`index.ts`), TUI (`tui.tsx`), and since 2026-12-10 a Desktop
  part — since 2026-12-18 the Rune window half under `gui/` (`plugin.toml`,
  `init.js` built from `gui/src` — D20). Not on npm yet; the author's own
  Desktop loads it from the local checkout.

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
4. The Desktop part (the Rune window half) has been verified in a sandboxed
   OpenCode Desktop 2.6.1, every surface but the command (see Verified
   behaviors). Not yet seen in the author's own Desktop after the rewrite,
   nor on macOS or Windows, nor against another Desktop release. Desktop
   2.5 and earlier (Electron) show no Desktop UI for it.

## Decision log

### Widget and data

- **D1 — shows used, not remaining.** Bars, percentages, and colors all express
  how much of each window is spent.
- **D2 — four source files, and a fifth for the Desktop.** `index.ts` (server
  part: keys, fetch, cache, warnings, RPC), `tui.tsx` (TUI part: widget, toasts,
  commands), `rpc.ts` (`zai.usage` JSON-Schema contract), `usage.ts` (pure
  logic; all tests). Modeled on voicebox-announce. The Desktop part (D20) joined on
  2026-12-10 as `gui.tsx` and became `gui/src/` on 2026-12-18; it holds
  layout only — every rule it applies is a tested function in `usage.ts`.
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
  14:00–18:00 UTC+8, fixed offset. Reconciled by D35: the legacy widget shows
  only the schedule-window label (peak hours / off-peak / peak in Nm); exact
  per-model/per-plan multipliers live in Model Hub routing config. The Desktop
  part keeps the same triggers and adds one: a forced re-ask once a window's
  reset time has passed (D20).

### Quota warnings

- **D6 — delivery via `ctx.session.synthetic` + TUI toast.** No system-prompt
  request hook (rejected: it mutates every request while active). The plugin never
  auto-interrupts; Esc stays human.
- **D7 — the wake window.** An idle session active within `warnWakeWindowMs`
  gets `resume: true` only when `warnWakeWindowMs` is set (it acknowledges and
  tells the user); a session mid-run gets `resume: false` — the message is
  steered into its run, never resumed. A staler idle session was parked at
  zero cost until its next turn; since D24 it is written to nothing and owed
  the notice. `warnActiveWindowMs` stays the activity window (it also gates
  model-less targeting); the wake window is separate, so waking more sessions
  never widens who is warned. The default wake window is 0 (2026-12-10, too
  many sessions woke), and since D25 it is the only way the plugin wakes an
  idle session. Verified: a parked message steers a running session within
  one model call.
- **D8 — targets.** Sessions in this location whose model comes from the provider.
  Subagent child sessions are skipped: the parent is warned and told not to start
  new subagents; waking a child mid-run would disrupt the parent's coordination.
  A parent with a mid-run child counts as having work in flight (`working`) and
  is woken whatever its idle time: the child is not told directly, so the pause
  has to reach the parent for the child to stop. Until D25 the code did not
  do that at the default wake window — `resume` needed `wakeWindow > 0` — so
  such a parent was told into its inbox and read the notice with its child's
  report (found 2026-12-18, D24). D25 makes the rule true:
  `resume = !running && (childrenRunning || inside the wake window)`, with
  the wake re-checked right before the send. A parent that is mid-run itself
  is steered, never resumed.
- **D9 — coding windows only.** MCP windows never trigger the pause warning: that
  cap disables tools, it does not stop the model.
- **D10 — dedup and hysteresis.** One warning per (window, reset cycle, level);
  re-arm only 10 points under the first level. State in `ctx.storage` survives
  restarts and hot-reloads.
  Deterministic IDs (`msg_zai-warn-<windowsHash>-<resetAt>-<sessionID>`) make
  delivery idempotent. Simultaneous crossings merge into one message. Toasts and
  pings are claimed server-wide in shared storage, so one toast per crossing.
- **D11 — restore notice.** When a warned cycle rolls over (or usage drops
  sharply after the scheduled reset — the pre-reset guard), the sessions
  warned for it hear that the quota is back. Until D25 `planRestore` woke
  (`resume: true`) a session that had work in flight when the warning was
  delivered (`working`) and was idle at the reset — that pause was the
  plugin's to undo. Since D25 the restore wakes nobody (the user's rule: "if
  it's not running anything don't wake them up. if they want to work after
  resets or updates they can set their own timers"): a session running at the
  reset is told at once (`resume: false`, read in its current run); every
  other warned session — `working` or not, archived included — is owed the
  notice and reads it at its next run. The copy informs ("This clears the
  earlier quota warning; no action is needed unless you paused work for
  it"), it never asks a woken session to continue. If another window is
  still over, the message says to keep holding off. Failed deliveries retry.
  Skipped when usage is already back over the threshold.
- **D12 — periodic server-side check** every `warnPeriodicMs` (5 min; 0 disables),
  so crossings caused by other projects still warn this location, and a reset
  is noticed while every warned session is idle.
- **D13 — `simulate` RPC** runs the full warning pipeline against a fake snapshot
  with real delivery — throwaway sessions only.
- **D22 — the resume goes only to sessions the warning actually paused.**
  Reported 2026-12-10: at a reset, agents that were neither working nor paused
  woke up. Cause: `commitWarn` recorded every session the warning was sent to,
  parked or not, and the restore used `resume: true` for all of them — so every
  session idle for up to a day (`TARGET_LOOKBACK_MS`) was woken. Rule then:
  each warned session records `working` (mid-run, or coordinating a running
  subagent, when the pause request was delivered), and the restore woke a
  session only if it was `working` and idle at the reset (`planRestore`); the
  rest got the restore notice parked. D24 parked nothing into idle sessions
  (the notice is owed), and D25 withdrew the last wake: `working` is now a
  record of how the session was told, and nothing is decided on it. Entries
  stored before `working` existed read as not working. Deleting a session
  also drops its pending restore.
  Rejected: parsing the agent's acknowledgement to detect a real pause (too
  fragile), and sending nothing to non-working sessions (a stale "pause until
  <time>" would stay in their context with nothing to cancel it).
- **D23 — several warning levels, 40, 60 and 90 by default.** One message
  per level per cycle instead of a single 95% crossing: at 40 the agent is
  told to spread smaller or easier tasks to other subscriptions (opencode
  go), at 60 that most work must move and Z.AI is reserved for review,
  planning and deep or hard problems, and at 90 or more to move all work
  to other subscriptions. The copy follows the level's place in the list (first spreads,
  second reserves, third and later pause); a single level falls back to the
  70/90 percent bands. `warnThresholds` replaces `warnThreshold` (still accepted);
  the re-arm band is 10 points under the first level; message IDs and toast
  claims include the level, so two crossings in one cycle cannot collide,
  and an old stored state is read as already warned at every level its last
  percent had crossed. Rejected: keeping 95 as the only crossing (too late
  to spread work), and a separate option per band (the level list is enough).
- **D24 — an idle session is owed the notice, not written to.** Reported
  2026-12-18: old sessions filled up with messages nobody read — three
  levels a cycle plus a restore notice — because every parked delivery
  lands in the session at once, whenever it runs again. Rule now: nothing
  is written into an idle session except the D11 wake.
  - **At a crossing** (`warningHeld`): a target with work in flight
    (mid-run, or with a running subagent) is told at once, steered into its
    run; so is an idle session that opted into waking (`warnWakeWindowMs`,
    `resume: true`). Every other target is **held**: nothing is sent, and
    the session is recorded in the location's warn state as owed
    (`WarnedSession.owed` true, `delivered` false). `commitWarn` still
    marks the level warned, so no fetch repeats it.
  - **On activation** (`deliverOwed`, on `session.execution.started` — a
    user message, a follow-up, an automation, a background child's report
    waking the parent; serialized through the state chain): the restore
    notices still in force are steered into the new run, then **one**
    warning for every window still over a warned level, at the highest of
    those levels, however many the session missed while idle
    (`planActivation`). Both are written from the latest reading the
    plugin evaluated — `WindowWarnState.cycle/lastPercent/label`, no
    fetch — with the held notice's own message id, so a resend after a
    failed save is idempotent. A notice out of force is released there: a
    warning whose window is under every warned level, a restore whose
    window went back over the threshold. A failed delivery leaves the
    notice owed for the next run.
  - **At the restore** (`planRestore`): told now (running), owed the notice
    for its next run (idle, with the pause instruction in its context), or dropped
    (owed a warning only: nothing was delivered that a notice could
    clear, and the warning died with the cycle). At the time a session that
    was `working` and idle was still woken (D11/D22); D25 withdrew that
    wake. A held restore sits in `pendingRestore` with `owed` true: a fetch
    retries only entries whose delivery failed, never a held one, and a
    failed steer into a session that has since gone idle becomes owed at
    that retry.
  - **State.** Entries stored before `delivered`/`owed` existed read as
    delivered and not owed: nothing was held then, and nothing already
    sent is sent again. Owed entries are pruned with their session and
    capped with their window (`MAX_WARNED_SESSIONS`); a week-stale window
    still expires unless a wake is still retrying, so a held notice
    expires with it.
  - `simulate` lists held sessions under `held`; its `resume: true`
    stays a forced wake past the hold, and its `resume: false` holds every
    idle session, wake window or not. With warnings off, nothing is
    delivered, held or not. Toasts and fetch triggers are unchanged.
  - **Rejected:** writing nothing to idle sessions ever (a session that
    was told and paused would keep a stale "pause until <time>" with
    nothing to cancel it — D22's reason stands, so the restore notice is
    owed rather than dropped); a request hook injecting the notice into
    the first model call (D6); a fetch before telling (a network round
    trip ahead of the steer, for a reading the evaluation already has);
    an in-memory state cache (measured: the notice lands 18–38 ms after
    the run starts, and the first model call has left by then either way);
    holding failed immediate deliveries too (left as it was).
- **D25 — the plugin never wakes an idle session; a parent with a running
  subagent is woken.** Decided with the author on 2026-12-18, on D24's open
  questions. The plugin starts a run in a session only when that session
  has work in flight; a session that is not running anything is never
  woken, at a crossing or at a reset — "if they want to work after resets
  or updates they can set their own timers".
  - **Crossing.** `classifyWarnTargets` wakes (`resume: true`) a parent
    whose subagent is mid-run, whatever its idle time — D8's rule, now
    true at the default wake window. Its message carries a line saying why
    it was woken and that the advice covers the child's work. A session
    mid-run itself is steered, never resumed: a wake would only queue a
    second run behind the one in progress. `warnWakeWindowMs` stays the
    opt-in and is the only way an idle session is woken; children are
    never messaged.
  - **Right before the send.** `refreshTarget` re-reads every target that
    is about to be told (`ctx.session.get`, its children when it is not
    itself running) and classifies it again, so a wake reaches only a
    session that still has a running subagent, a steer only one still in a
    run of its own, and a session that has since gone idle is held. A
    target is never resumed on the classification alone. The restore reads
    liveness the same way (`liveRestoreState`), and `deliverOwed` re-reads
    it before each notice it sends: a run that already ended leaves the
    rest owed.
  - **Restore.** `planRestore` no longer has a wake: a session running at
    the reset is told, every other warned session is owed the notice —
    `working` or not. `restoreMessageText` lost its "continue where you
    paused" variant; the notice only informs. `commitWarn`'s cap keeps the
    newest entries, working or not.
  - `simulate`'s `resume` stays as a test tool for throwaway sessions and
    moves only a session with nothing in flight: `true` forces a wake,
    `false` holds every such one. A parent with a running subagent is
    woken either way, a session in a run of its own steered either way.
  - The listing's hold and the re-read's verdict are two pure steps
    (`heldOnListing`, `deliveryOf`), so the wake window counts the same
    at both; the first cut of D25 lost it at the first and was caught in
    review.
  - **Rejected:** waking a parent only inside the wake window (the user
    asked for the wake at the default; the pause has to reach it while the
    child still runs); keeping the D11 wake for sessions that were working
    when warned (the user's rule is about what is running now, not what
    was); dropping the `working` record (the `simulate` report still
    reads it).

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
  **The one exception:** the Desktop part is prebuilt (D20) — the app's
  window loads CommonJS, one `.js` file at a time, and compiles no
  TypeScript.
- **D16 — release pipeline** mirrors opencode-zai-limits: tag → CI via
  `workflow_call` (a tag cannot ship with a failing build) → tag must equal
  package.json version → `npm pack` + tarball smoke test → publish via trusted
  publishing (OIDC, no stored token) → GitHub Release with the tarball. Existing
  versions are skipped, so re-runs are safe. Actions pinned by SHA.
- **D17 — bootstrap publish by hand.** npm's trusted-publisher setting needs an
  existing package, so v0.1.0 was published manually (OTP), then the tag ran the
  pipeline with the publish step skipped.
- **D18 — `files` ships exactly** `index.ts`, `tui.tsx`, `rpc.ts`, `usage.ts`,
  `gui/plugin.toml`, `gui/init.js`, `gui/icons/ring.svg`, README, LICENSE
  (9 files; 173 kB unpacked, 51.3 kB packed, of which the built window half
  is 25.2 kB). Tests, `gui/src`, `gui/tsconfig.json`, `gui/plugin.schema.json`,
  the build and check scripts and `.github` stay out: the app reads
  `plugin.toml`, `*.js`, `locales/*.json` and `icons/*.svg` from the
  manifest's folder and nothing else. `bun gui/check.mjs` fails when
  something in that folder is not shipped, or an export target is not.
- **D19 — peers stay as declared** (the host provides them); `solid-js` is pinned
  `>=1.9.12 <2` — Solid 2 types mismatch the TUI runtime.

### Desktop part

- **D20 — a third part for OpenCode Desktop.** The window half under `gui/`
  is the plugin's `./gui-experimental`: `package.json` points that export at
  `gui/plugin.toml`, the manifest of a Psychoscript plugin — CommonJS
  JavaScript run by OpenCode Desktop's own VM — for Desktop 2.6 and later,
  the native app on Rune. It replaced the Electron-era Solid bundle
  (`gui.tsx` → `dist/gui-experimental.cjs`) on 2026-12-18: Desktop 2.6
  refuses that bundle ("legacy Electron .cjs GUI bundle is no longer
  supported; migrate to Psychoscript plugin.toml") and shows no Desktop UI,
  while the server and TUI parts keep running. The Psychoscript contract
  (1.21 in Desktop 2.6.1) is still experimental: a break fails only the
  Desktop UI (Settings → Extensions → Plugins shows the plugin as failed,
  and the app prints `plugin zai-usage: <error>` to its stderr). Decided
  with the author on 2026-12-10, carried over on 2026-12-18:
  - **Placement — the session header; a pill where there is none.**
    `ctx.AddSlot({ at: "session.header" })`, the row with the session's
    title, beside the app's own context indicator: visible without
    navigation and never squeezed — the title truncates first, and the
    slot's `compact` flag shrinks the item to the percent alone. Under
    768 points wide the app has no session header, so a
    `ctx.AddComposerPill` above the prompt box stands in there, with the
    details as its `renderMenu`; the two never show at once. Rejected:
    `AddTitlebarItem` (a pill at the titlebar's end), the pill alone (not
    the header), a dialog on click (modal), a side panel (hidden until
    opened), `window.bottom` (a whole strip for one number).
  - **The headline window.** `tightestWindow`: the coding window with the
    least headroom; any coding window outranks the MCP allowance (D9). No
    coding window → the fullest of any kind; no windows → the item hides.
    Inline reset time when it fits: `◔ 5h 86% used · 9:41 AM`.
  - **A popover, not a dialog.** `ctx.AddPopover` and `Popover.Toggle`,
    anchored on the item's `key`: the host places it, moves focus in,
    closes it on Escape or an outside click and returns focus to the item.
    A plugin popover is bare, so the part draws its card (`surface-1`,
    `border-weak`, `shadow: floating`). Gone with the popover open — the
    model was switched, the reading lost its windows, the item stopped
    drawing (the timeline left the screen, the layout turned narrow), the
    window routed elsewhere — it is closed, after the frame, never from
    inside a render.
  - **Gating — the TUI's rule, shared.** `matchesWidgetProvider` on the
    session's selected model: `Composer.Model()`'s provider for the routed
    session, else the session's own; `tui.tsx` calls the same function, so
    the two cannot drift. The author accepted that switching the model
    after hitting the cap hides the reset time. A session without a model
    takes the composer's last selection, and the item follows that.
  - **Data — `zai.usage` only.** One `getUsage` when an indicator comes on
    screen, naming the session's location and server:
    `Server.RpcAsync("zai.usage", "getUsage", { force }, { directory,
    server })` answers `{ ok, status, json: { output } }`; the location is
    the call's option, not part of its input. `updated` and `warning`
    events over `Server.OnEvent("rpc.zai.usage.")` (one subscription: the
    host owns the connection, across a server restart too, and
    `Server.Connected` asks again when it comes back); a 5-minute refresh
    while an indicator is visible, as the TUI; and a forced re-ask once a
    window's reset time has passed. That last one is needed because the
    server's periodic check does not run when `warnPeriodicMs` is 0 or
    warnings are off: `pendingReset` names the earliest reset later than
    the fetch itself, the re-ask waits `RESET_SETTLE_MS` (3 s) past it, and
    follows up after 15 s, 45 s and 120 s while the API still shows the old
    cycle. A location still loading its plugins answers `rpc.unavailable`
    (`isRpcUnavailable` in `usage.ts`); the part asks again after 1, 2, 4
    and 8 s before it shows "usage unavailable" with a Retry. That retry is
    a guard the sandbox could not make fire (see Verified behaviors): the
    app shows a session only once its location has finished loading its
    plugins, so the item's first ask always found the RPC.
  - **A failed ask keeps the reading.** A quota error comes back as a
    reading with `ok: false` and replaces what is on screen: a muted item,
    the error in the popover, Retry. An ask that fails on the way — the
    transport, an RPC error — keeps the last good reading on screen; the
    popover then says `last refresh failed: …` and its button reads Retry
    until a reading arrives. Asks in flight are counted, so two that
    overlap do not report idle after the first ends.
  - **Capability — `server-write`.** The app lets a window call a plugin
    RPC only under that capability: without it `Server.RpcAsync` and a
    hand-rolled `POST /api/rpc/…` both fail with "does not declare
    required capability server-write", while plain `GET`s need none
    (measured). So the manifest declares it, and the one-time enable card
    reads "requests the capabilities below — Send actions and mutations to
    OpenCode servers [server-write]" although the part only ever calls its
    own usage RPC. Decided with the author on 2026-12-18; the README
    explains it. Rejected: listening to events only (the card would say
    read-only, but the item would stay empty until the server fetched on
    its own, and Refresh and the reset re-ask would go).
  - **Trust.** Before the window half first runs the app asks; the answer
    is keyed to the plugin's files (a sha256 in the app's database table
    `plugin_trust`), so every changed file under `gui/` asks again. In the
    author's checkout that is every rebuild. Settings → Extensions →
    Plugins has Reload and a switch that turns the Desktop part off.
  - **Build — esbuild, measured.** The half must be one CommonJS file: the
    window's VM loads `.js` only (a `require("./x.ts")` answers "module not
    found", measured), provides `@opencode/*` and `@rune/*` itself, and
    the manifest's folder is its root (`require("../usage")` answers
    "require path escapes script folder"). So `gui/src/*.ts` — TypeScript,
    importing its rules from `usage.ts` — is bundled into `gui/init.js` by
    esbuild (`bun gui/build.mjs`), which is committed; `bun run check:gui`
    rebuilds in memory and fails when the file differs, validates
    `gui/plugin.toml` against the schema `@opencode/plugin` publishes
    (beside the manifest, or beside the check script where the release
    smoke test finds it: it runs that script from a checkout against an
    unpacked tarball, which ships no schema) and the package wiring, loads
    the entry the way the app does, and runs `tsc -p gui`.
    Rebuild after any change to `gui/src`, `usage.ts` or `rpc.ts` — the
    file inlines what it uses from the last two. Three bundlers were
    measured in the real VM, in the order the author asked for:
    - Vite 8.4.2, library build, `formats: ["cjs"]` (rolldown): builds,
      29.5 kB, does not load — `plugin zai-usage: TypeError:
      Object.setPrototypeOf is not a function.` Its runtime helper calls
      it; the VM has no such function.
    - tsdown 0.23.10 (rolldown 1.5.1): the same runtime preamble, byte for
      byte, the same failure. (Also: with the out dir set to the folder
      itself, its default `clean` emptied it, sources included.)
    - esbuild 0.28.2 (`--bundle --format=cjs --platform=neutral
      --target=es2021`): 25.1 kB, loads; its helpers use only
      `Object.defineProperty` and its kin. Its one warning
      (`commonjs-variable-in-esm`: the entry uses `module` in a
      `"type": "module"` package) is silenced on purpose — the app hands
      the entry its own `require`, `module` and `exports`.
    `check:gui` also fails if the built file ever references
    `Object.setPrototypeOf`, `Object.preventExtensions` or `Intl.`.
  - **The VM's limits, measured (2026-12-18).** No reactive tracking: a
    render re-runs when the host redraws, whenever that is — every signal
    the plugin fires, at minimum the 30 s clock. A render must not fire a
    signal (a fire asks for the redraw that runs it) nor write a store: a
    store write inside a render looped the redraw (the window's revision
    moved hundreds of times a second and snapshots stopped settling; the
    same happened to a scratch-only debug recorder that alternated two
    values). It may change plain state, as the header's render does when it
    notes that the item is on screen. State lives in plain variables
    (`gui/src/model.ts`); an event handler or a deferred task fires
    `ctx.CreateSignal()`, and a render puts `.Version()` in its
    `view.Memo` version. Timers are armed by a due time, never by a delay:
    a slot's render runs at every redraw, and a delay re-armed there is
    moved every time (a review caught the reset chase's follow-ups being
    pushed out of reach that way). `Intl` is undefined and `toLocale*`
    answers, but not in the locale asked for, so reset times go through
    `formatResetWith` (`usage.ts`) with the app's `I18n.Date` and English
    weekdays; `Date` keeps the local zone. Timers are `task.delay`
    (seconds) and `task.wait`: the chase and cadence timers are cancelled
    on `ctx.Disposing`, and the clock loop and a retry wait in flight end
    by their own `disposed` check. Events carry `serverId` but no
    directory, so a reading from another server than the shown session's
    is ignored.
  - **Look.** No style sheet (there is no CSS): `ui.*` props with the
    app's semantic tokens (`status-success`, `status-warning`,
    `status-danger`, `text-muted`, `surface-4`), so it follows the theme
    with no work of its own. The ring is `ui.progressCircle`. The pill's
    icon is `gui/icons/ring.svg` in `currentColor`, so the tone shows
    without a built-in glyph that means something else.
  - **Reference.** The patterns follow `anak1n-twelf/opencode-rune-usage`
    ("Go usage+", MIT, installed at
    `~/.local/share/rune-opencode.stable/plugins/go-usage`): its manifest,
    plain CommonJS, the 30 s `task.wait` clock, the self-drawn popover
    card. No code was copied.
### Agent tool

- **D21 — a `zai_usage` tool for agents.** The server part registers one tool
  (`ctx.tool.transform`) that answers with the same snapshot the widget
  renders: every window's used/left percent (plus absolute units when the API
  reports them), its reset time, the plan level, the age of the reading and
  the peak pricing; `force: true` bypasses the cache. Rejected: an MCP server
  (a second process and transport for one read), and injecting usage into
  every request (it mutates every prompt and goes stale). The tool is
  read-only: it starts no session and spends no quota beyond the model call
  that asked.

## Verified behaviors

- Live warning round trip in a throwaway session: warning received and
  acknowledged, agent paused; restore ping after rollover, agent resumed.
- First production crossing 2026-12-09: 5h window reached 95%; the warning and the
  after-reset ping both delivered to real sessions, zero manual steps.
- Steering works (D7); the periodic check fires with no turns anywhere; dedup
  survives hot-reloads; MCP at 99% with coding at 5% warns nothing.
- Held notices (D24), sandboxed end to end on 2026-12-18: a scratch
  `opencode serve`, a loopback quota endpoint and a loopback
  OpenAI-compatible model endpoint that logs every request and holds a
  response open on demand (recipe below).
  - A crossing while one session was mid-run: told at once (`resume:
    false`, `working`); the message arrived during the run's first model
    call and was read at that run's next model call, before the session
    went idle. The two idle sessions: `held`, their message lists
    unchanged.
  - Three crossings in one cycle (40, 60, 90) with every session idle:
    `0/3 warned, 3 held` each time, nothing written anywhere.
  - One of them starting a run: exactly one warning, at 90%, from the
    latest reading (92%, the then-current reset time), logged 18–38 ms
    after the run started. The model first sees it at the run's **second**
    call: the first goes out within ~100 ms of the run start, before the
    execution event has reached the plugin. Restore notices the same.
  - The restore: two sessions told while running were woken at once
    (`resumed 2/2` — the D11 wake, withdrawn the same day by D25, next
    entry); one told while idle was `held` and read the notice at its
    next run; one that only owed a warning was `dropped`, and its next run
    carried no notice at all.
  - A server restart between the hold and the activation: still delivered.
  - A parent with a running subagent (the model endpoint had the parent
    spawn one), before D25: told at once, `resume: false, working: true`,
    the notice waiting in the parent's inbox, the child never messaged,
    the parent not woken (the default wake window is 0). When the child's
    report started the parent's next run, its first model call carried
    both the report and the notice.
- D25, sandboxed the same day with the same stand-ins (on port 49557 —
  49555 had been taken by Rune's own sandbox server in the meantime): a
  parent with a running subagent was `warned` with `resume: true, working:
  true` at the default wake window; the wake started a run in the parent
  whose first model call carried the warning and the woken-parent note,
  and the child was never written to. At the restore with that parent idle:
  `woken 0, told 0/0 running, held 1` — it was `working` when warned, and
  the rule before D25 would have woken it. In a second cycle a session
  running at the reset was told in its run (`told 1/1 running`,
  `resume: false`), two sessions that only owed a warning were `dropped`,
  and a session told while idle was held and read "Quota restored … This
  clears the earlier quota warning" at its next run, 18 ms after the run
  started. Not re-run: a target that ends between the listing and the
  re-read — that path is the liveness read, with no live trigger in the
  sandbox. After the review fix, the opt-in wake window was re-verified
  with `warnWakeWindowMs` at 20 s: an idle session inside it was woken at
  the crossing (`resume: true, working: false`, a run started and read
  the warning), one past it `held` with nothing written and told at its
  next run 20 ms after the run start, and a mid-run one steered
  (`resume: false, working: true`).
  - Not seen in the sandbox: the toast (no TUI attached), the Desktop
    part, and a crossing that arrives through a real fetch (unchanged code:
    `simulate` runs the same `runEvaluation`).
- Restore targeting (D22), sandboxed end to end on 2026-12-10 with a loopback
  model endpoint that holds a run open on demand (`/tmp/opencode/
  zai-usage-desktop/sandbox/e2e-restore.sh`). At the warning a mid-run session
  was parked and marked working, an idle session past the wake window was
  parked and not working, a fresh idle session and two parents with running
  subagents were woken (the parents marked working). At the reset only the
  idle working parent was woken (`resumed 1/1, informed 4/4`); the session
  running at the reset, the archived parent and both idle sessions got the
  notice parked, and the two subagent children were never messaged. Also
  seen there: `ctx.session.list` returns child sessions with `parentID`, a
  finished run sets `time.idle`, and `ctx.session.get` still answers for an
  archived session.
- Installs verified from git and from npm in isolated sandboxes: a warm RPC
  returns the full plugin config from the installed package.
- 64/64 tests, typecheck clean, CI green, Release v0.1.0 shipped through the
  pipeline.

### Desktop part (sandboxed OpenCode Desktop 2.6.1, 2026-12-18)

The Rune window half, built from this checkout by esbuild and reached the
way the app reaches it: a scratch copy of the package with the retargeted
export, a standalone scratch server (`opencode serve --port 49555`) whose
`GET /api/plugin/gui?id=zai-usage` returned the manifest descriptor with no
legacy warning, and the real `/usr/bin/opencode-desktop` 2.6.1 on Xvfb with
a private D-Bus, attached to that server and driven over `--inspect-socket`
(recipe below). A loopback quota endpoint answered the fetches and logged
every hit. 122 tests, both typechecks and `check:gui` clean at the time.

- The enable card: `Enable plugin "Z.AI Coding Plan usage"?`, badge
  `Package`, the source and the manifest's folder, then `Requested
  capabilities — 1 — Send actions and mutations to OpenCode servers
  [server-write]`. Enable loaded the half; a changed file under `gui/`
  asked again.
- Shows on a session whose model is `zai-coding-plan/…`, in the session
  header after the app's context ring and cost: `◔ 5h 86% used · 9:41 AM`,
  red at 14% left, amber at 36% left, green at 59% left (the ring, the
  percent and the bar take the tone).
- A title too long for the row shrank it to the ring and `41%`; the
  accessible name still read every window.
- Click opened the popover (300 px wide, the app's card look): `Z.AI Coding
  Plan`, `MAX plan · just now · off-peak 0.5×`, one row per window with a
  bar and `resets …`, Refresh and Close. Refresh forced a fetch (the
  endpoint logged it within a second).
- Another client's forced refresh (the stand-in moved 86 → 64) moved the
  item with no pointer involved: the `updated` event.
- 700 px wide: no header item; the composer pill `◦ 5h 64% used · 9:46 AM`
  above the prompt box, amber. Its click opened the details with Refresh
  and no Close, and that Refresh forced a fetch. 1280 px: the header
  again, no pill.
- A session without a model of its own showed the item too: its composer
  had the window's last selection, a Z.AI model, so its next prompt would
  go there — the gating rule, not a leak.
- A reset 14 s after a forced read: a forced fetch followed 17 s after the
  read (reset + `RESET_SETTLE_MS`) with nothing touched, the endpoint
  answered a new cycle, and the headline moved to the new tightest window
  (`Weekly 41% used · Sun 7:58 AM`).
- `simulate` on the scratch server (an idle throwaway session) showed the
  toast `Z.AI quota — 5h window 97% used — resets 09:58`.
- The server, RPC and TUI modules load unchanged with `@opencode/plugin`
  2.6.3 on the 2.5.1 CLI and on 2.6.1 (a standalone server each, the RPC
  answering; the TUI module imported under bun). A fresh install already
  resolved `^2.4.0` to 2.6.3; only the checkout's lockfile held 2.4.0.
- The packed tarball (`bun pm pack`) holds `gui/plugin.toml`,
  `gui/init.js` and `gui/icons/ring.svg`, and
  `.github/scripts/smoke-gui.mjs` accepts it — also from a copy of the
  checkout without `node_modules`, as the release runner has it.

Not verified: the command `Z.AI usage: refresh now` (registered without an
error; the palette it lives in has no pointer entry — it opens with Ctrl+K
— and the inspect socket's key events were not worked out; its `run` is
the popover's Refresh plus a toast, both seen), the retry on
`rpc.unavailable` (as before: a session shows only once its location has
loaded its plugins), the author's own Desktop after the rewrite, the
`server-write` card on it included, macOS, Windows, any other Desktop
release, and `@opencode/plugin/tui` 2.6.x inside a 2.5.1 TUI process (only
the module's load was checked).

### Desktop part, Electron era (sandboxed OpenCode Desktop 2.4.5, 2026-12-10)

History: the Solid bundle this design replaced (D20). Its findings about
the app's behavior still describe the window half where the API is the
same. Two things it did are corrected in the window half: its reset chase
skipped the first follow-up (it counted the ask before looking the delay
up, so the follow-ups ran after 45 s and 120 s, never 15 s), and its
popovers closed only on a model switch or a reading without windows.
Loaded from this checkout into a scratch Desktop — a scratch `HOME`, its
service on another port, a loopback quota endpoint and a loopback model
endpoint — and driven through its main process under `--inspect`. 78/78 tests
and typecheck clean at the time.

- Shows on a session whose model is `zai-coding-plan/…`, and only then: with
  the default model switched to another provider the item went away, and it
  came back when the model did, with no reload. Home and drafts show nothing.
- `5h 86% used · 02:51` red at 14% left, amber at 36% left, green at 78% left.
  With the 5h window at 22% and the weekly at 41%, the headline became
  `Weekly 41% used` on its own.
- A title too long to fit shrank it to `41%`; the tooltip then read
  `Weekly 41% used · Sun 00:58`.
- Click opened the popover (300 px wide, `z-index: 45`) with every window. Its
  Refresh forced a fetch. A click elsewhere and Escape closed it. Focus moved
  in on open, Tab reached Refresh and Close, and Escape returned focus to the
  item.
- Another client's forced refresh moved the item 86% → 64% with no pointer
  involved.
- Every ask named the routed session's location, seen in the page's own
  requests as `getUsage?location[directory]=…`: after a deep link to a
  session in another directory, in the wide layout and in the narrow one,
  from either popover's Refresh, and from the command.
- An ask rejected at the transport while a reading was on screen: the
  reading stayed, the popover said `last refresh failed: Transport: Failed
  to fetch` and offered Retry, and Retry cleared it.
- A reset 6 s after a forced read: a request followed 3.0 s after the reset
  time with nothing touched, and the item left the old percent.
- The server fetching on no schedule of its own (`warnPeriodicMs: 0`): a
  request came exactly 300.0 s after the item came on screen, and the reading
  moved with it.
- The service stopped and restarted by the app (~6 s): the part read again by
  itself, and a later forced refresh still reached it — the new client was
  subscribed.
- A rejecting endpoint: a muted item, the error in the popover, and Retry
  fetching again once the endpoint recovered.
- 700 px wide: no header item, the pill above the prompt box with the host's
  popover on click. 1280 px: no pill.
- `simulate` delivered a warning and the Desktop showed the toast
  `Z.AI quota — 5h window 97% used — resets 03:01`; the recovery showed
  `Z.AI quota — 5h window restored: 61% used` with the success look.
- The command palette listed `Z.AI usage: refresh now`. Running it forced
  a fetch (the endpoint logged the request 76 ms later) and showed the
  summary toast, and the item moved with it.
- Settings → Extensions → Plugins: off withdrew the Desktop UI, on restored
  it. A rebuilt bundle reloaded the part in the open window. The dark scheme
  followed with no change of the plugin.

Not reachable in the sandbox: the part's retry on `rpc.unavailable`. Two
runs with a scratch copy of the plugin whose server part registered its RPC
3.5 s late — in every location, then in the routed session's location alone
— never brought the error to the window: the item mounted only after the
registration, and data followed 6–63 ms later. The retry is read, not run.
Also not verified: macOS, Windows, any Desktop release other than 2.4.5, the
author's own Desktop.

## Known limitations (accepted)

- A same-cycle re-warn after re-arm is absorbed as a duplicate — the session is
  still paused in that scenario, so nothing is lost.
- Sessions whose synthetic delivery failed miss that cycle's warning and ping.
  A failed held delivery is different: the notice stays owed for the next run.
- A session told at activation (D24) reads the notice at its run's second
  model call, never the first.
- A session that paused for a warning is not resumed by the plugin (D25): it
  picks the work up at its next run, where the restore notice waits for it,
  or when the user says so.
- A parent woken at a crossing costs one run: it reads the notice, and
  whatever it then decides about its child is its own call.
- A held notice is judged against the last reading the plugin evaluated. With
  `warnPeriodicMs` at 0 and no turns anywhere, that reading can be old.
- A session that only ever owed a warning is dropped at the restore; if it
  still holds a pause instruction from a cycle whose state has since expired
  (a week absent from the API) or been cleared by `simulate`, nothing clears
  it.
- The first request to a cold location answers `rpc.unavailable` (plugins register
  asynchronously); retry — documented behavior in peer plugins too. The TUI
  shows it as "usage unavailable (click to retry)"; the Desktop part asks
  again by itself for up to 15 s before it shows the same.
- The Desktop item exists only where the app has a session header. Under
  768 px wide the pill stands in, and the host shows no pill in a subagent's
  session. OpenCode Desktop 2.5 and earlier show no Desktop UI at all (D20).
- The command `Z.AI usage: refresh now` was registered but not run in the
  sandbox (D20, Verified behaviors).

## Recipes and gotchas

- **Sandboxed testing:** point `XDG_CONFIG_HOME`, `XDG_DATA_HOME`,
  `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `XDG_RUNTIME_DIR` at scratch dirs for a
  fully isolated OpenCode. The managed-service port is global: run
  `opencode service set port 49413` in that env first, or `plugin list` and `api`
  collide with the real service on 49374. Stop only the sandbox service.
- **RPC smoke test** (two requests — the first bootstraps the location):
  `opencode api post '/api/rpc/zai.usage/getConfig?location[directory]=<dir>' -d '{"input":{}}'`.
- **Sandboxed warning run, without the managed service** (2026-12-18). Under
  the scratch XDG dirs and `HOME`, `opencode serve --hostname 127.0.0.1
  --port 49557` is a standalone server (pick a port nothing else uses: Rune's
  own sandbox server took 49555 during the D25 rerun); it prints a password
  and the CLI takes it as `OPENCODE_PASSWORD` with `--server
  http://127.0.0.1:49557`.
  Set `opencode service set port 49413` in that environment anyway: an
  `opencode api` call without `--server` goes to the managed service, and
  without the setting it tries to start one on the real service's port.
  Paths: `/api/session` (create, with `title` and `model`
  `{providerID, id}` — a session without a model ran on a free default
  model), `/api/session/<id>/prompt` with `{"text"}`,
  `/api/session/<id>/message`, `/api/session/<id>/inbox` (what is admitted
  but not yet read), `/api/rpc/zai.usage/<method>?location[directory]=<dir>`.
  Sessions land in the server's own directory. A loopback model needs a
  provider under `providers` (plural; `provider` is the old key and drops
  `package`/`settings`) with `package:
  "@opencode/ai/providers/openai-compatible"`, `settings.baseURL` on
  127.0.0.1 and an id of its own: an id that matches a built-in provider
  keeps that provider's real endpoint, whatever `settings` say. Name that
  id in the plugin's `providerIDs` option. The server's events and the
  plugin's `[zai-usage]` lines are on the server's stdout, not in the
  scratch `opencode.log`, which only holds CLI lines. `simulate` with
  `resetInMs` gives every call a different cycle key; pass `resetAt` to
  stay in one cycle. Run the stand-ins detached (`setsid nohup … &`),
  and with bun's real path (`~/.proto/tools/bun/<version>/bun`) when the
  script lives under `/tmp`.
- **Sandboxed Desktop testing** (OpenCode Desktop 2.6.1, the Rune app;
  verified 2026-12-18). Nothing is left of the Electron recipe: the app is
  `/usr/bin/opencode-desktop`, a native binary, and it is driven over
  `--inspect-socket`, not Node's `--inspect`. Setup, in this order:
  1. Scratch dirs under `/tmp/opencode/rune-sandbox/` (`home`, `runtime`
     with mode 700), and `HOME` plus the five XDG variables pointing into
     them; `OPENCODE_DISABLE_AUTOUPDATE=1`; no `DISPLAY` or
     `WAYLAND_DISPLAY` of the real session.
  2. The scratch server: under that env, in a scratch work dir,
     `opencode-cli serve --hostname 127.0.0.1 --port 49555`. It prints one
     password line: export it as `OPENCODE_PASSWORD` (the CLI) and
     `OPENCODE_SERVER_PASSWORD` (the app — without the second the app
     gets 401 and opens "Connect to a server"). Start it with neither
     variable set, or it keeps the old one and prints nothing. Its
     `~/.config/opencode/opencode.json` names the scratch copy of the
     package and, for gating, a model under the `zai-coding-plan` id
     (`providers.zai-coding-plan.models`); sessions made through the API
     with that model are the ones the item shows on.
  3. The app: `timeout 240 xvfb-run -a -s "-screen 0 1600x1000x24"
     dbus-run-session -- prlimit --as=6G opencode-desktop --inspect-socket
     <scratch>/inspect.sock --inspect-background`, detached, with
     `OPENCODE_SERVER_URL=http://127.0.0.1:49555` and
     `OPENCODE_NO_LOCAL_SERVER=1`. `capped` cannot start inside the
     private bus (it needs the user's), so bound the run with `timeout`
     and `prlimit` instead. Pass no URL argument: a deep link makes the
     app look for its default service and open the connect screen. The
     first run downloads a 138 MB browser engine into the scratch cache.
     Vulkan finds the GPUs under Xvfb here; its "No DRI3" warnings are
     harmless.
  4. Drive: JSON-RPC 2.0, newline-delimited, over the unix socket —
     `hello`, `windows`, `tree` (the element tree with keys and labels),
     `find`, `action` (`click` on a `key`, with the window's `revision`
     from `windows`; retry on -32007, the revision moves under a pointer
     blink), `input` (`events: [{ type: "type", text }]`), `snap` (a PNG;
     it refuses to overwrite), `window.resize` (`width`, `height`),
     `quit` (`{ confirm: true }`). The first card is the plugin's enable
     card (`plugin-trust-enable`). Sessions open through the `search`
     switcher (rows `palette-row-session:<id>`). The app's stderr carries
     plugin errors as `plugin <id>: <error>`.
  5. To see what the window half sees, a scratch-only build can write
     into a plugin store; it lands in the scratch app database
     (`~/.local/share/rune-opencode.stable/opencode.sqlite`, table
     `state`, name `plugin.<id>`), readable after `quit`. Write only when
     the value changes: alternating two values from a render loops.
  6. After the last run, look for a scratch managed service the app left
     (`serve --service` with the scratch `HOME` in its environment) and
     stop that one; it is not the author's service, which has the real
     `HOME`.
- **Which location an ask named, and when:** the loopback quota stand-in
  logs every hit with its time. A hit the CLI did not force is the
  window's: the one 3 s after a reset time is the forced re-ask.- **A running server keeps the `./gui-experimental` target it first resolved
  for a package path** (server 2.6.1, measured 2026-12-18): after that export
  changes in place — a local checkout moved from the legacy bundle to
  `plugin.toml` — even a plugin reload still answers the old target, and
  `GET /api/plugin/gui` stays 404, with `ignoring invalid ./gui-experimental
  export` in the log. Restart the service (`opencode service restart`) to
  see the change in a Desktop attached to it. Whether an installed update
  needs it too was not measured (an updated package gets a new directory).
- **Never print the real `~/.config/opencode/service.json`:** it holds the
  local service's password.
- **Hot reload:** plugin edits reload into the running server; check
  `~/.local/share/opencode/log/opencode.log` for `[zai-usage]` errors.

### Model Hub (2026-12-26)

- **D26 — one plugin, two views: legacy Z.AI widget plus Model Hub.** The
  existing `zai_usage` tool, key resolution order (D3), warning pipeline
  (D6–D13, D22–D25), TUI widget and Desktop header item stay intact; `hub.ts`
  and `routing.ts` add the shared subscription view. Keeping the legacy
  surfaces until the new dashboard is proven means a hot-reload cannot leave
  the author without quota visibility.
- **D27 — supported integrations only; unavailable is not healthy.** Go quota
  comes from `GET /api/experimental/usage/limits`, authenticated with the
  local OpenCode service's own URL and password from
  `$XDG_STATE_HOME/opencode/service.json` (HTTP Basic username `opencode`).
  ZAI keeps its monitor quota API. Verified against @opencode/plugin 2.6.3 and
  OpenCode 2.6.7 `/openapi.json`: `UsageLimits.Info` is
  `{workspace, go, budgets}` with `additionalProperties:false`, and
  `/api/integration` manages connections only — no ChatGPT/Codex quota field
  exists on the OpenCode HTTP API. ChatGPT/Codex instead uses the official
  local `codex app-server` stdio JSONL protocol (`initialize` →
  `initialized` → `account/rateLimits/read`) via `gpt.ts`: fixed argv, no
  shell, bounded timeout/bytes, sanitized quota fields only (limitId,
  ordinaryUsageAllowed, usedPercent, windowDurationMins, resetsAt seconds),
  never account IDs, paths, raw payloads or credential files. The official
  schema's explicit `ordinaryUsageAllowed: null` means unavailable and is
  never inferred healthy from percentages; `false` is a valid blocked/limited
  state, so reported windows are kept fresh and marked `limited` (zero
  headroom) instead of discarding them as temporary unavailability and backing
  off. Background polls pass `excludeResetCreditDetails: true` since reset
  credits are ignored. Partial/single windows are shown honestly without
  fabricating the missing window (codex 0.180 currently reports weekly in
  `primary` with `secondary: null`) and never count as fully healthy for
  routing. Gemini remains unconfigured and reports
  `fetchedAt: 0` with no automatic retries. Failed providers back off
  exponentially (30s doubling capped 15min, with the delay
  `min(15min, max(exponential, Retry-After))`); one ZAI retry state in
  `getUsage` serves legacy, hub, UI and tools, only real attempts count.
- **D28 — two-ring dashboard, keyboard command without `/usage` collision.**
  Outer ring = weekly remaining, inner ring = 5h/rolling remaining, pace
  marker beside them and names below; hover details include recent and
  sustainable rates, projected exhaustion and rolling-window uncertainty.
  Desktop uses two pinned `ui.progressCircle` nodes; the TUI has no progress
  circle, so it uses ring glyphs `○ ◔ ◑ ◕ ●` with the same semantics. Both
  expose a bound command (`ctrl+alt+u` TUI, `mod+shift+u` Desktop) with the
  slash name `/model-hub`, leaving the host's native `/usage` untouched.
- **D29 — one shared cached snapshot, bounded local history.** `getHub`
  single-flights adapter fetches (ZAI + one shared limits call), dedupes by
  TTL, keeps the last good reading through a failed refresh marked `stale`,
  and records at most 400 history points / 7 days. Projections are guarded
  until >=10% of the window elapsed and >=20% used, never project past
  `resetAt`, and cap rolling 5h windows at medium confidence with an explicit
  uncertainty note.
- **D30 — routing config in its own file, advisory only.**
  `~/.config/opencode/model-routing.jsonc` (fallback:
  `model-routing.example.jsonc` shipped in the package) holds models,
  strengths, costs, variants, `providerSubscriptions`, `modelSubscriptions`
  overrides, groups (`cheap-strong`, `strong-thinking`, `3d`, `quality`) and
  per-agent ordered `models` + `groups`. `opencode.jsonc` stays minimal.
  Validation checks the live `ctx.model.list()` catalog when available, and
  every recommendation states that manual overrides always win, alongside
  reasons, alternatives and discouraged models (including
  `deepseek-v4.1-flash-fast` and real limited/exhausted quotas).

- **D31 — no preferred subscription, no fixed percentage policy, ahead-of-pace
  notices instead.** Decided 2026-12-26: treat ZAI, Go, GPT and future
  subscriptions equally. Ranking uses ordinary agent model/group preference
  order, capability and cost; only real readings make a candidate ineligible
  (unavailable, stale, incomplete, limited or fully exhausted). No provider
  priority, reserve/spare roles, fixed percentage thresholds or mandatory
  review override remain in `model-routing.jsonc`, local instructions or
  scoring. Legacy 40/60/90 warnings are off by default so they cannot
  conflict with ahead-of-pace notices: one advisory synthetic message per
  (session, provider, window, reset cycle) for active sessions, deduped in
  storage, never waking idle sessions and never automatically demoting or
  blocking a model. MCP and display-only windows never warn.
- **D32 — folder routing layers, OpenCode policy intersection, explicit
  unknown quota.** Decided 2026-12-26: load
  `<folder>/.opencode/model-routing.jsonc` from every ancestor of the actual
  request/session working directory (root -> leaf), layered over
  `~/.config/opencode/model-routing.jsonc` (or the bundled example). Settings
  merge deterministically (models shallow per ref, groups replace, agents
  shallow per field); restrictions stack (allowlists intersect, denylists
  union) and invalid restrictions or unreadable local rules fail closed. Per-
  directory caches keyed by resolved directory and file fingerprint mean
  sibling folders/sessions never share rules or hub snapshots; config edits
  reload on the next call. Verified against OpenCode 2.6.7 schema/
  `/api/config`: `provider.use` policies are last-match-wins within a file and
  broader configuration overrides narrower (managed/system > Console > global
  > direct outer>inner > `.opencode` outer>inner); `ctx.model.list()` and
  `/api/model` already omit denied providers, while `/api/config` documents
  expose policy metadata per location. The effective gate is the intersection
  of native OpenCode policy (provider.use, legacy enabled/disabled providers,
  disabled models, live catalog) and folder restrictions; a routing allowlist
  can never broaden native policy. Explicitly requested blocked models return
  no recommendation and no fallback; alternatives stay allowed. Subscription
  adapters are skipped on paths whose policy excludes their provider (no ZAI,
  Go, GPT or Gemini quota queries), with an explicit `excluded by effective
  policy` unavailable entry. Models with no usage adapter can declare
  `"quota": "unknown"`: usable when allowed, `headroom: null`, never assumed
  healthy; unmapped models without it still never count as healthy. Gitec's
  `.opencode/model-routing.jsonc` allows only `claude-agent` with unknown
  quota, and its `opencode.jsonc` natively denies `*` then allows
  `claude-agent`. Provider IDs do not bind accounts: the work Claude login is
  still a user responsibility, and plugin restrictions remain advisory to
  OpenCode's own policy enforcement.

- **D33 — bundle a portable orchestrator agent, registered only when absent.**
  Decided 2026-12-26: OpenCode 2.6.7's supported server API exposes
  `ctx.agent.transform(editor)`; `editor.update(id, cb)` creates a missing
  agent with `Agent.Info.default(id)` before running the callback and edits an
  existing one otherwise. The plugin therefore checks `editor.get("orchestrator")`
  inside the transform and returns without calling `update` when any global or
  project agent file/config already defines that ID. Existing user overrides
  stay untouched; no other agent is modified and no duplicate is created.
  When absent, `orchestrator.ts` sets mode `subagent`, the portable prompt
  derived from the author's markdown orchestrator, and appends only
  `question:* deny` and `subagent:orchestrator deny` after the defaults. No
  model, path, global file, credential or workspace state is hardcoded; the
  prompt defers to workspace guidance/policies/tools/agents when present and
  degrades gracefully when optional tools or agents are absent. Option
  `orchestratorAgent: false` disables registration; cleanup disposes the
  transform registration. Verified in an isolated HOME with no global agent
  markdown: the plugin-only server registers exactly one `orchestrator` at
  both a root workspace and a nested repo (mode subagent, no model, 5872-byte
  portable system prompt, default permissions plus two denies); adding a
  project `.opencode/agents/orchestrator.md` override in a sibling nested dir
  preserved its custom prompt/description while the plugin skipped it. The
  current server also preserves the author's global and Gitec orchestrator
  files unchanged. Limit: registration happens wherever the server plugin
  loads; other clients/environments need the package installed or their own
  agent file. The provider ID/model choice still follows effective workspace
  policy and is never forced by this agent.

- **D34 — Claude usage via opt-in Claude Code statusLine bridge; policy-gated
  and fallback-safe.** Decided 2026-12-26: Claude Code 2.1.357 exposes no
  scriptable `claude usage` command (`/usage` is interactive; `-p` prompts are
  billable and forbidden), so Model Hub uses the documented local `statusLine`
  JSON contract: `rate_limits.five_hour` / `rate_limits.seven_day`
  (`used_percentage`, `resets_at` epoch seconds). `claude.ts` +
  `claude-statusline.ts` form a safe bridge: stdin is parsed in memory, only
  those quota fields plus the bridge's wall-clock capture time are atomically
  written (owner-only 0600) under
  `$XDG_STATE_HOME/opencode/zai-usage/claude-usage.json` (default
  `~/.local/state/opencode/zai-usage/claude-usage.json`); malformed/window-less
  input never overwrites a previous reading; no credentials, keychain,
  transcripts, paths, prompts, settings edits or logs. Existing statusLine
  output is preserved only through explicit user configuration of
  `--forward <command>` or `ZAI_USAGE_CLAUDE_STATUSLINE_FORWARD`; the bridge
  never changes Claude settings and falls back to its compact
  `Claude 5h … · 7d …` line if forwarding fails. Folder opt-in is separate:
  routing config top-level `claudeUsage: true` (default false, merged per
  layer) AND effective provider policy must allow `claude-agent`
  (`policy.ts` maps subscription `claude` to `claude-agent` and denies it
  otherwise). The reader is never touched for excluded/not-enabled folders or
  siblings; hub caches/backoff are per directory and Claude has its own
  `backoff.claude` state. Models can now keep `quota: "unknown"` while also
  configuring `providerSubscriptions: ["claude"]`: a fresh healthy reading is
  used (headroom known), partial/stale/unavailable readings fall back to
  explicit unknown quota, and a fresh limited or fully exhausted window still
  blocks. Reading freshness is 15 minutes; reset-past windows are discarded.
  UI: Claude is a compact card/pill in TUI/Desktop with hover details and a
  quiet unavailable/policy tooltip (Gemini still hidden). Gitec's local
  routing file (metadata only) now sets `claudeUsage: true` and maps its
  Claude models to `providerSubscriptions: ["claude"]` with unknown fallback.
  Verified by unit/spawn tests (215 pass), typecheck, GUI rebuild/check,
  package dry-run, and a live isolated plugin test with fake service/network
  proving no quota fetches and no cross-sibling bleed; live real Claude Code
  statusLine data was not exercised because that requires explicit user
  opt-in in Claude settings and real subscription usage.

- **D35 — per-model peak schedules, near-peak warnings and effective-rate
  forecasts (reconciles D5).** Decided 2026-12-27: peak handling moved to
  explicit routing config evaluated by `peak.ts`: top-level
  `peak.nearPeakMinutes` (default 30) and optional `peak.providers` defaults,
  plus per-model `peak` partial overrides (field-level merged across routing
  layers; `false` disables). Schedules use IANA timezone, ISO weekdays,
  local start/end and offPeakRate/peakRate against standard credit rate.
  Missing/invalid model schedule is UNKNOWN and never treated as off-peak.
  Verified official rules (retrieved 2026-12-27): Z.AI current credits plan
  peaks Mon-Fri 14:00-18:00 Asia/Singapore (UTC+8), weekends off-peak all
  day, off-peak 50% standard credit rate (peak 1x std => 2x off-peak burn)
  for current models GLM-5.4/5.3/5.3-Flash with distinct per-model standard
  multipliers; Z.AI notice (2026-07-30) gives legacy Plan V2/Team model rates
  GLM-5.4 0.67x/2x (=2.99x), GLM-5.3 1x/3x (=3x), GLM-5.3-Flash 0.2x/0.6x
  (=3x) and says legacy plans keep calculation until billing cycle changes;
  GLM-5.3-Flash Nov 24 2026-Jan 31 2027 50% promo is temporary, not encoded
  as peak. Official docs for OpenCode Go (rolling 5h/weekly Monday 00:00
  UTC/monthly; no time-of-day rate), OpenAI ChatGPT/Codex (5h/weekly limits,
  model/speed multipliers; no clock-time rate), Claude Code (5h/weekly limits;
  dynamic capacity management, no fixed peak schedule), Gemini (daily/minute
  quotas subject to high-demand availability, no fixed schedule) were checked;
  all remain unknown (not off-peak) and unconfigured. Observed/metered
  usedPercent/remainingPercent/recent/historical/baseline projection are never
  re-charged. New derived fields: effectiveRemainingPercent =
  remainingPercent / current multiplier (null unknown), peakMultiplier, and
  piecewise peakAdjustedProjectedExhaustAt using the observed burn demand scaled
  at future schedule boundaries until reset. Recommendation ranking penalizes
  peak models (larger multiplier more penalty) so suitable eligible non-peak
  models win, while explicit model requests, workspace restrictions and
  limited/exhausted quotas are preserved; near-peak warns (deduped) without
  re-ranking off-peak. Snapshot text/JSON, hub cards/hover/pill badges
  (peak/peak soon/peak varies), model catalog and legacy zai_usage/legacy
  widget labels (window-only status; no universal rate claim) surface status,
  time to change, multiplier and advice. Mixed per-model schedules stay mixed
  with per-model rows. Tests cover fake-clock boundaries incl weekdays/weekends,
  DST IANA timezone, near-peak 30m/override, credits vs legacy per-model rates,
  layer inheritance, effective capacity/piecewise forecasts, explicit/limited
  overrides, Claude-only policy, unknown-not-offpeak, dedup, and UI/text/JSON.
  Local routing config, published example, bundled orchestrator prompt,
  global MODEL_BUDGET.md and active global orchestrator guidance updated with
  the same rules; default assumption for local Z.AI config is the current
  credits plan (legacy override snippet documented; plan type cannot be
  auto-detected without account access).

- **D36 — keep the Desktop window bundle free of `globalThis` and server-only
  peak evaluation; restore Model Hub header.** Decided 2026-12-27 after the
  Model Hub disappeared from the OpenCode Desktop session header following the
  service restart. Reproduced with `opencode-desktop --plugin-dir
  "$PWD/gui" --plugin-index` from the repository root in a scratch
  HOME/XDG: `plugin zai-usage: ReferenceError: Unknown identifier
  'globalThis'. at peak.ts (init.js:152:16)`. The peak feature had been merged
  into `peak.ts` with `const IntlCtor = globalThis.Intl`, and `gui/init.js`
  evaluates `peak.ts` at load through `usage.ts` / `view`; the Desktop Rune VM
  has no `globalThis` (nor `Intl`), so the entire window half failed to load
  and neither the legacy header item nor the Model Hub header registered.
  Server-side tools and RPC were unaffected because the server has both
  globals. Fix: `peak.ts` is again GUI-safe types/constants/labels plus the
  fixed-offset helper (no `Intl.` and no `globalThis`); all IANA timezone
  parsing/evaluation lives in server-only `peakEval.ts` (routing/hub/tests
  import it; GUI modules import only `peak.ts`). `gui/check.mjs` now rejects
  the literal `globalThis` alongside `Object.setPrototypeOf`,
  `Object.preventExtensions` and `Intl.`, and `test/peak.test.ts` loads the
  built `gui/init.js` in a Function sandbox with `globalThis` shadowed as
  undefined and asserts the window half defines cleanly (red on the broken
  bundle, green after rebuild). Verified: rebuilt `gui/init.js` has no
  `globalThis`/`Intl.`; scratch `--plugin-index` reports `zai-usage 0.1.0
  (contract 1.15, Dev, On)` with `zai-usage.usage` and `zai-usage.model-hub`
  session.header slots and no error; tests, typecheck and check:gui pass. The
  already-running Desktop window had loaded the broken bundle before the fix
  and does not hot-reload without `--plugin-hot`; it needs the Settings >
  Extensions > Plugins **Reload** action (or an approved app restart), with no
  trust/settings changes made here.

- **D37 — usage-first Model Hub guidance and removal of the legacy
  `/zai-usage` UI command/alias.** Decided 2026-12-27: orchestrator/plugin
  instructions now direct the main session to view `/model-hub` (or, for
  agents, take a fresh `usage_snapshot` reading as the tool equivalent), then
  use `model_recommendations`/`model_catalog` over the routing config to choose
  suitable models from real current usage, task capabilities, effective
  workspace policies and peak status. They explicitly forbid relying on stale
  numbers from earlier rounds and keep explicit `model` overrides and
  workspace restrictions (e.g. Claude-only workspaces) authoritative. Updated:
  bundled `orchestrator.ts` prompt, repo AGENTS/README, local
  `~/.config/opencode/AGENTS.md`, `agents/orchestrator.md`,
  `MODEL_BUDGET.md`, and the `usage_snapshot`/`model_recommendations` tool
  descriptions. Audit for an old separately installed zai-usage plugin found
  none: the only plugin is the active local checkout (id `zai-usage`, package
  `opencode-zai-usage-guard`), already the Model Hub implementation; no
  duplicate directory, npm dependency, workspace config entry or plugin-list
  entry exists. The only old surface was the legacy `/zai-usage` refresh
  command/alias inside this plugin, so those command registrations were
  removed from `tui.tsx` and `gui/src/setup.ts` (palette/slash), while the
  active Model Hub, RPC/storage, `zai_usage` tool and legacy Z.AI widget
  compatibility surface remain intact. GUI rebuilt and tests assert only the
  `dashboard`/`model-hub` command remains.

- **D38 — mandatory fresh-usage delegation, cheap implementation/strong
  review, coordinator orchestrator and exhaustion-only dispatch guard.**
  Decided 2026-12-27 after an orchestrator delegated to a Z.AI model despite
  Z.AI weekly quota being fully exhausted (0% left; built-in explore/general/
  review agent defaults were Z.AI models and an inherited/default model bypassed
  guidance). Bundled `orchestrator.ts` (MAIN_GUIDANCE, HANDOFF_GUIDANCE,
  ORCHESTRATOR_PROMPT/DESCRIPTION), repo/local AGENTS/README/MODEL_BUDGET,
  local `~/.config/opencode/agents/orchestrator.md` and the routing configs now
  require, before EVERY delegation or worker launch — single/small tasks,
  parallel batches, retries, follow-ups, continuations, inherited/default
  selections — a fresh `usage_snapshot` (or `/model-hub`) then
  `model_recommendations` per intended agent/task and an explicit eligible
  `model` when the recommendation differs from the default; never assign
  exhausted/limited/missing/stale/incomplete/unavailable quotas (unknown is
  not healthy); preserve explicit user choices, permissions and workspace
  restrictions; no automatic switching. Guidance also makes implementation
  prefer capable lower-cost models first (DeepSeek Flash, HY Flash, or an
  eligible cheap Z.AI model such as GLM-5.3-Flash when healthy) with stronger
  independent review (GPT Sol example when available/allowed), and makes the
  orchestrator a cheap capable coordinator that delegates implementation/
  research/review, consults a stronger eligible model only for genuinely
  complicated multi-step work, and reserves strongest models for complex
  precision, 3D and review. Routing scoring adds a generic cost-fit preference
  for implementation/delegation/orchestrator roles (never provider priority),
  low-effort fit for cheap implementation/delegation tasks, and example/local
  preferences exempt explicit overrides; example/local routing configs add
  cheap ZAI GLM-5.3-Flash#low and GPT Sol #medium/#high entries and reorder
  general/review/orchestrator preferences. `model_routing_setup` now notes an
  existing global config and requires an additive approved merge preserving
  existing entries/comments/restrictions; starter includes valid
  cheap-strong/general/review/orchestrator scaffolding. Supported pre-dispatch
  enforcement investigated in OpenCode 2.6.7: session hooks are `Effect<void,
  never>` (context/prompt/model.resolve have no rejection channel; model.resolve
  is experimental and same-provider switch only), and Code Mode `agent()`/
  `agent.start()` resolve models internally without tool hooks. The only
  supported rejection point is `ctx.tool.hook("execute.before")` (Promise API
  converts a thrown error to Tool.Error and fails that call alone). Implemented
  `dispatchGuard.ts` + registration: only direct `subagent` tool calls; mirrors
  SubagentTool resolve order (explicit > agent model > parent session; for
  continuations explicit/agent-change > existing child model) using
  `ctx.agent.list()` and `ctx.session.get()`; inspects fresh non-stale complete
  mapped subscription readings and blocks only on an unexpired binding window
  with `limited: true` or remainingPercent <= 0, ignoring display-only/MCP
  windows, pace/projection-only warnings, stale/incomplete/unavailable/unknown
  readings, expired resets and policy-excluded subscriptions; fail-open on
  internal errors; never switches models; option `dispatchGuard: false`
  disables; cleanup disposes. Limit: Code Mode `agent()`/`agent.start()` and
  `llm()` are not covered by the guard and rely on guidance. Verified:
  dispatch guard unit/plugin-hook tests with fake fetch/clock (default ZAI
  blocked, healthy/explicit/continued healthy allowed, disabled option skips),
  routing preference tests, 249 tests (1506 assertions) pass, typecheck and
  check:gui clean, final tarball 25 files includes dispatchGuard.ts, and
  isolated packed-install HOME/XDG smoke loaded plugin zai-usage active
  (server/tui/rpc/gui) with bundled orchestrator prompt/guidance, no local
  agent/AGENTS/routing files and working getConfig RPC. Live tools reflect the
  changes (implementation/orchestrator top = opencode-go/deepseek-v4.1-flash#low,
  ZAI cheap/GLM discouraged as weekly fully exhausted; GPT temporarily
  unavailable in backoff at check time, so review fell back to Go DeepSeek
  high). No service restart, credential access, provider settings change,
  commit or push.

- **D39 — model-following Model Hub indicator, weekly-exhausted 5h
  suppression and consolidated legacy UI.** Decided 2026-12-27 after the user
  reported that a Z.AI-only indicator showing 5h while weekly was exhausted
  was pointless and that switching models should follow the chat model.
  Shared GUI-safe helpers in `hubDisplay.ts`/`hubFormat.ts` map supported
  active model metadata (Desktop `providerId/modelId` from the routed
  composer or session, TUI `providerID/modelID` from `ui.model.current()`)
  to subscription ids: built-in provider metadata for Z.AI (including the
  configured `providerIDs` option), OpenCode Go, OpenAI/ChatGPT and Claude,
  with an optional configured mapping (`subscriptionMapping`,
  `providerSubscriptions`, `modelSubscriptions`) layered over it. Unknown
  models are explicitly unmapped; a mapped subscription that is excluded,
  unavailable or has no readable card yields a neutral **Model Hub**
  indicator and never borrows another family's quota. `DisplayCard` now
  carries `weeklyExhausted`, `shortSuppressed`, `shortVisible` and
  `shortHiddenReason`; weekly at zero/hard-limited suppresses the 5h value and
  inner ring (blank cell/dropped TUI row, not the `—` of a genuinely
  unreported window), forces weekly "Limit" status, and keeps weekly status
  plus reset countdown and a hidden-note in hover detail. Desktop now
  registers one `model-hub` session.header slot, one popover and one narrow
  pill (legacy `zai-usage` header/popover/pill removed); the TUI registers one
  Model Hub sidebar widget (legacy Z.AI widget removed) whose focus line
  follows the active model while listing all subscriptions. Backend
  `zai_usage`, `getUsage`/`getHub` RPCs, storage, warnings and routing/quota
  data are unchanged; Desktop legacy RPC cadence runs only if a legacy
  surface is registered. Limitation: the window does not read the server
  routing config's per-model `providerSubscriptions`; it uses supported
  Desktop/TUI model metadata plus mapping passed through existing plugin
  options when available. Verified with fixtures covering model switching,
  unmapped/excluded/unavailable/no-reading/loading, configured mapping,
  compact/narrow layouts, weekly 0/reset, healthy/partial Codex, single UI
  surface registration, 261 tests, typecheck, check:gui (rebuilt
  `gui/init.js`) and an isolated scratch `opencode-desktop --plugin-index`
  showing one `zai-usage.model-hub` slot/popover and no load errors; no
  shared service restart, config/private-file access, commit or push.

- **D40 — explain unreported five-hour ChatGPT/Codex windows.** The
  Codex 0.180 app-server schema exposes an allowlisted plan type and nullable
  quota windows, but no explicit applicability flag. Text and JSON
  `usage_snapshot` output explain that some Pro Codex quotas may be
  weekly-only. A null window, even on Pro Lite, means not reported; no
  percentage is fabricated and routing still requires the missing window.
  The server and UI share the required-window checks.
