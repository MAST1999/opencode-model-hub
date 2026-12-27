"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// peak.ts
var DEFAULT_ZAI_PEAK_SCHEDULE, FIXED_OFFSETS;
var init_peak = __esm({
  "peak.ts"() {
    "use strict";
    DEFAULT_ZAI_PEAK_SCHEDULE = {
      timezone: "Asia/Singapore",
      days: [1, 2, 3, 4, 5],
      startMinute: 14 * 60,
      endMinute: 18 * 60,
      offPeakRate: 0.5,
      peakRate: 1,
      nearPeakMinutes: 30,
      source: "https://docs.z.ai/devpack/overview",
      plan: "Z.AI GLM Coding Plan credits-based (current)"
    };
    FIXED_OFFSETS = {
      "Asia/Singapore": 8 * 60,
      "UTC": 0,
      "Etc/UTC": 0
    };
  }
});

// usage.ts
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function errorSnapshot(error, fetchedAt, source) {
  return { ok: false, level: "", windows: [], error, fetchedAt, source };
}
function rpcErrorType(json) {
  if (!isRecord(json)) return void 0;
  return typeof json.type === "string" ? json.type : void 0;
}
function isRpcUnavailable(answer) {
  if (answer.ok) return false;
  return rpcErrorType(answer.json) === "rpc.unavailable" || /^RPC is unavailable:/.test(answer.error ?? "");
}
function rpcFailureMessage(answer) {
  const message = isRecord(answer.json) ? answer.json.message : void 0;
  if (typeof message === "string" && message) return message;
  return answer.error ?? (answer.status > 0 ? `http status: ${answer.status}` : "usage unavailable");
}
function formatAge(epochMs, now = Date.now()) {
  const seconds = Math.max(0, Math.round((now - epochMs) / 1e3));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return `${hours}h ago`;
}
function matchesWidgetProvider(providerID, providerIDs) {
  if (!providerID) return false;
  const id = providerID.toLowerCase();
  return providerIDs.some((configured) => configured.toLowerCase() === id) || WIDGET_PROVIDER_SUBSTRINGS.some((needle) => id.includes(needle));
}
function widgetProviderIDs(raw) {
  const listed = Array.isArray(raw) ? raw.filter((item) => typeof item === "string" && item.trim() !== "").map((item) => item.trim().toLowerCase()) : [];
  return listed.length > 0 ? listed : DEFAULT_PROVIDER_IDS;
}
function pendingReset(windows, fetchedAt, now = Date.now()) {
  let pending;
  for (const window of windows) {
    if (window.resetAt === null || window.resetAt <= fetchedAt) continue;
    if (pending !== void 0 && pending.window.resetAt !== null && pending.window.resetAt <= window.resetAt) continue;
    pending = { window, delayMs: Math.max(0, window.resetAt + RESET_SETTLE_MS - now) };
  }
  return pending;
}
function windowCycleKey(window) {
  return window.resetAt === null ? "" : String(window.resetAt);
}
var DEFAULT_PROVIDER_IDS, WIDGET_PROVIDER_SUBSTRINGS, RESET_SETTLE_MS, DEFAULT_WARN_THRESHOLDS, DEFAULT_WARN_THRESHOLD, TARGET_LOOKBACK_MS, STALE_STATE_MS;
var init_usage = __esm({
  "usage.ts"() {
    "use strict";
    init_peak();
    DEFAULT_PROVIDER_IDS = ["zai-coding-plan", "zhipuai-coding-plan"];
    WIDGET_PROVIDER_SUBSTRINGS = ["zai-coding", "zhipu"];
    RESET_SETTLE_MS = 3e3;
    DEFAULT_WARN_THRESHOLDS = [40, 60, 90];
    DEFAULT_WARN_THRESHOLD = DEFAULT_WARN_THRESHOLDS[0];
    TARGET_LOOKBACK_MS = 24 * 36e5;
    STALE_STATE_MS = 7 * 864e5;
  }
});

// hubDisplay.ts
function isShortWindow(id) {
  return id === "5h" || id === "rolling" || /^\d+h$/.test(id);
}
function isWeeklyWindow(id) {
  return id === "weekly" || /^\d+d$/.test(id);
}
function ringGlyph(remainingPercent) {
  const value = Math.min(100, Math.max(0, remainingPercent));
  if (value <= 0) return "\u25CB";
  if (value < 25) return "\u25D4";
  if (value < 50) return "\u25D1";
  if (value < 75) return "\u25D5";
  return "\u25CF";
}
function paceMarker(pace) {
  switch (pace) {
    case "ahead":
      return "\u2191";
    case "under":
      return "\u2193";
    case "even":
      return "\u2192";
    case "limited":
      return "\u2715";
    case "idle":
      return "\xB7";
    default:
      return "?";
  }
}
function ringWindows(windows) {
  const coding = windows.filter((window) => window.kind === "coding" && !window.displayOnly);
  const outer = coding.find((window) => window.id === "weekly") ?? coding.find((window) => isWeeklyWindow(window.id)) ?? null;
  const inner = coding.find((window) => window.id === "5h" || window.id === "rolling") ?? coding.find((window) => isShortWindow(window.id)) ?? null;
  return { outer, inner };
}
function requiredWindowIDs(subscriptionID, applicability) {
  const base = subscriptionID === "go" ? ["5h", "weekly", "monthly"] : ["5h", "weekly"];
  if (!applicability || applicability.notApplicable.length === 0) return base;
  return base.filter((needed) => !applicability.notApplicable.some((omitted) => needed === "5h" ? isShortWindow(omitted) : omitted === needed));
}
function missingRequiredWindowIDs(subscription) {
  return requiredWindowIDs(subscription.id, subscription.windowApplicability).filter(
    (needed) => !subscription.windows.some(
      (window) => (needed === "5h" ? isShortWindow(window.id) : window.id === needed) && window.kind !== "mcp" && !window.displayOnly && window.resetAt !== null
    )
  );
}
function hasRequiredWindows(subscription) {
  return missingRequiredWindowIDs(subscription).length === 0;
}
function normalizedModelIdentity(input) {
  if (!input) return null;
  const providerRaw = input.providerID ?? input.providerId ?? "";
  const providerID = typeof providerRaw === "string" ? providerRaw.trim() : "";
  if (!providerID) return null;
  const modelRaw = input.modelID ?? input.modelId ?? null;
  const modelID = typeof modelRaw === "string" && modelRaw.trim() ? modelRaw.trim() : null;
  const variantRaw = input.variant ?? null;
  const variant = typeof variantRaw === "string" && variantRaw.trim() ? variantRaw.trim() : null;
  return { providerID, modelID, variant };
}
function stringList(value) {
  if (!Array.isArray(value)) return void 0;
  const list = value.filter((item) => typeof item === "string" && item.trim() !== "").map((item) => item.trim());
  return list;
}
function subscriptionRecord(raw) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return void 0;
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    const list = stringList(value);
    if (list !== void 0 && key.trim() !== "") out[key.trim()] = list;
  }
  return Object.keys(out).length > 0 ? out : void 0;
}
function readSubscriptionMapping(raw) {
  if (typeof raw !== "object" || raw === null) return void 0;
  const record = raw;
  const nested = record.subscriptionMapping;
  const source = typeof nested === "object" && nested !== null && !Array.isArray(nested) ? nested : typeof record.providers === "object" || typeof record.models === "object" ? record : void 0;
  const providers = subscriptionRecord(source?.providers) ?? subscriptionRecord(record.providerSubscriptions);
  const models = subscriptionRecord(source?.models) ?? subscriptionRecord(record.modelSubscriptions);
  if (!providers && !models) return void 0;
  return {
    ...providers ? { providers } : {},
    ...models ? { models } : {}
  };
}
function lookupSubscription(list, key) {
  if (!list) return void 0;
  const wanted = key.toLowerCase();
  for (const [candidate, value] of Object.entries(list)) {
    if (candidate.toLowerCase() === wanted) return [...new Set(value.map((id) => id.trim()).filter((id) => id !== ""))];
  }
  return void 0;
}
function subscriptionsForModel(input, options = {}) {
  const model = normalizedModelIdentity(input);
  if (!model) return [];
  const provider = model.providerID.toLowerCase();
  const mapping = options.mapping;
  if (mapping?.models && model.modelID !== null) {
    const base = `${provider}/${model.modelID.toLowerCase()}`;
    const keys = model.variant ? [`${base}#${model.variant.toLowerCase()}`, base] : [base];
    for (const key of keys) {
      const configured = lookupSubscription(mapping.models, key);
      if (configured !== void 0) return configured;
    }
  }
  if (mapping?.providers) {
    const configured = lookupSubscription(mapping.providers, provider);
    if (configured !== void 0) return configured;
  }
  const providerIDs = widgetProviderIDs(options.providerIDs);
  if (matchesWidgetProvider(provider, providerIDs)) return ["zai"];
  if (provider === "opencode-go") return ["go"];
  if (provider === "openai" || provider === "chatgpt" || provider === "codex" || provider === "chatgpt-codex") return ["gpt"];
  if (provider === "claude-agent" || provider === "anthropic" || provider === "claude") return ["claude"];
  return [];
}
function formatRate(perHour) {
  if (perHour === null || !Number.isFinite(perHour)) return null;
  if (perHour === 0) return "0%/h";
  const abs = Math.abs(perHour);
  if (abs < 0.01) return "<0.01%/h";
  if (abs < 1) return `${perHour.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}%/h`;
  if (abs < 10) return `${perHour.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")}%/h`;
  return `${perHour.toFixed(1)}%/h`;
}
var init_hubDisplay = __esm({
  "hubDisplay.ts"() {
    "use strict";
    init_usage();
  }
});

// hubFormat.ts
function countdown(resetAt, now) {
  if (resetAt === null || !Number.isFinite(resetAt)) return "Reset time unknown";
  const diff = resetAt - now;
  if (diff <= 0) return "Reset soon";
  const minutes = Math.floor(diff / 6e4);
  if (minutes < 1) return "under 1m";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes % 1440 / 60);
  const mins = minutes % 60;
  if (days > 0) return `in ${days}d${hours > 0 ? ` ${hours}h` : ""}`;
  if (hours > 0) return `in ${hours}h${mins > 0 ? ` ${mins}m` : ""}`;
  return `in ${mins}m`;
}
function paceCue(pace) {
  switch (pace) {
    case "ahead":
      return "Faster";
    case "under":
      return "Slower";
    case "even":
      return "Even";
    case "limited":
      return "Limit";
    case "idle":
      return "Fresh";
    default:
      return "\u2014";
  }
}
function paceWords(pace) {
  switch (pace) {
    case "ahead":
      return "faster than time";
    case "under":
      return "slower than time";
    case "even":
      return "even pace";
    case "limited":
      return "limit reached";
    case "idle":
      return "just started";
    default:
      return "pace unavailable";
  }
}
function toneFor(remaining, limited = false) {
  if (limited || remaining === null || remaining < 25) return "danger";
  if (remaining < 50) return "warning";
  return "success";
}
function toneColor(tone) {
  return tone === "danger" ? "status-danger" : tone === "warning" ? "status-warning" : "status-success";
}
function pct(value) {
  return `${Math.round(value)}% left`;
}
function rateHoverLine(window, now) {
  const parts = [];
  const recent = formatRate(window.recentRatePerHour);
  const sustainable = formatRate(window.sustainableRatePerHour);
  if (recent !== null) parts.push(`recent ${recent}`);
  if (sustainable !== null) parts.push(`sustainable ${sustainable}`);
  if (window.projectedExhaustAt !== null) {
    parts.push(`projected ${countdown(window.projectedExhaustAt, now)} (${window.projectionConfidence})`);
  }
  if (window.rollingUncertainty) parts.push("rolling window, estimate only");
  return parts.length > 0 ? parts.join(" \xB7 ") : null;
}
function peakBadge(peak) {
  if (!peak) return "";
  if (peak.status === "peak") return "peak";
  if (peak.status === "near-peak") return "peak soon";
  if (peak.status === "mixed") return "peak varies";
  return "";
}
function peakHoverLines(sub) {
  const peak = sub.peak;
  if (!peak) return [];
  const lines = [];
  if (peak.status === "mixed") {
    lines.push("Peak: varies by model");
    for (const model of peak.models) {
      const next2 = model.nextChangeInMinutes !== null ? ` \xB7 next change in ${model.nextChangeInMinutes}m` : "";
      lines.push(`${model.model.split("/").pop()}: ${model.phase === "unknown" ? "no confirmed schedule" : model.label}${next2}`);
    }
    return lines;
  }
  const next = peak.nextChangeInMinutes !== null ? ` \xB7 next change in ${peak.nextChangeInMinutes}m` : "";
  lines.push(`Peak: ${peak.status === "unknown" ? "no confirmed schedule (not assumed off-peak)" : peak.label}${next}`);
  if (peak.status === "peak" || peak.status === "near-peak") lines.push(peak.advice);
  return lines;
}
function hoverDetail(sub, now) {
  const lines = [sub.name];
  const { outer, inner } = ringWindows(sub.windows);
  const weeklyExhausted = outer !== null && (outer.limited || outer.remainingPercent <= 0);
  const shortSuppressed = inner !== null && weeklyExhausted;
  for (const window of sub.windows) {
    if (window.displayOnly || window.kind === "mcp" || sub.id === "zai" && window.id === "monthly") continue;
    if (shortSuppressed && inner !== null && window.id === inner.id && window.kind === inner.kind) continue;
    const effective = window.effectiveRemainingPercent;
    const suffix = effective !== void 0 && effective !== null && window.peakMultiplier !== null && window.peakMultiplier !== void 0 && window.peakMultiplier > 1 ? ` \xB7 effective ${Math.round(effective)}% at ${window.peakMultiplier}\xD7 burn` : "";
    const pace = weeklyExhausted && outer !== null && window.id === outer.id && window.kind === outer.kind ? "limited" : window.pace;
    lines.push(`${window.label || window.id} ${pct(window.limited ? 0 : window.remainingPercent)} \xB7 ${countdown(window.resetAt, now)} \xB7 ${paceWords(pace)}${suffix}`);
  }
  if (shortSuppressed) lines.push("5h hidden while weekly is exhausted");
  lines.push(...peakHoverLines(sub));
  const binding = sub.windows.filter((w) => !w.displayOnly && w.kind === "coding").sort((a, b) => a.remainingPercent - b.remainingPercent)[0];
  if (binding) {
    const rates = rateHoverLine(binding, now);
    if (rates) lines.push(rates);
  }
  if (sub.windows.some((w) => !w.displayOnly && w.rollingUncertainty)) lines.push("5h rolling window, estimate only");
  const applicability = sub.windowApplicability;
  if (applicability && applicability.notApplicable.includes("5h")) lines.push("5h not applicable on this weekly-only quota");
  else if (applicability && applicability.notReported.length > 0) lines.push(`Not reported: ${applicability.notReported.join(", ")} (not confirmed non-applicable)`);
  if (!hasRequiredWindows(sub)) lines.push("Partial quota: some windows were not reported");
  return lines.join("\n");
}
function cardFor(sub, now) {
  if (sub.status !== "ok") return null;
  const { outer, inner } = ringWindows(sub.windows);
  if (!outer && !inner) return null;
  const weeklyRemaining = outer ? outer.limited ? 0 : outer.remainingPercent : 0;
  const shortRemaining = inner ? inner.limited ? 0 : inner.remainingPercent : 0;
  const weeklyExhausted = outer !== null && (outer.limited || outer.remainingPercent <= 0);
  const shortSuppressed = inner !== null && weeklyExhausted;
  const shortVisible = inner !== null && !weeklyExhausted;
  const shortHiddenReason = shortVisible ? null : shortSuppressed ? "suppressed" : "unavailable";
  const weeklyPace = weeklyExhausted ? "limited" : outer?.pace ?? "unknown";
  const weeklyGlyph = outer ? ringGlyph(weeklyRemaining) : "\xB7";
  const shortGlyph = inner ? ringGlyph(shortRemaining) : "\xB7";
  const rings2 = outer && inner && shortVisible ? `${weeklyGlyph}${shortGlyph}${paceMarker(inner.pace)}` : outer && shortSuppressed ? `${weeklyGlyph}${paceMarker(weeklyPace)}` : outer && !inner ? `${weeklyGlyph}\xB7${paceMarker(weeklyPace)}` : !outer && inner ? `\xB7${shortGlyph}${paceMarker(inner.pace)}` : `${weeklyGlyph}${shortGlyph}${paceMarker(inner?.pace ?? outer?.pace ?? "unknown")}`;
  const monthly = sub.windows.find((window) => window.id === "monthly" && !window.displayOnly);
  const monthlyTone = toneFor(monthly ? monthly.limited ? 0 : monthly.remainingPercent : null, monthly?.limited === true);
  return {
    id: sub.id,
    name: sub.name,
    weeklyRemaining,
    shortRemaining,
    weeklyPresent: outer !== null,
    shortPresent: inner !== null,
    weeklyExhausted,
    shortSuppressed,
    shortVisible,
    shortHiddenReason,
    weeklyLabel: outer?.label || "Weekly",
    shortLabel: inner?.label || "5h",
    weeklyCue: outer ? paceCue(weeklyPace) : "\u2014",
    shortCue: inner ? paceCue(inner.pace) : "\u2014",
    weeklyPace,
    shortPace: inner?.pace ?? "unknown",
    rings: rings2,
    monthlyShort: monthly && sub.id === "go" ? `Monthly ${pct(monthly.limited ? 0 : monthly.remainingPercent)}` : null,
    monthlyRemaining: monthly && sub.id === "go" ? monthly.limited ? 0 : monthly.remainingPercent : null,
    monthlyTone,
    stale: sub.stale,
    partial: !hasRequiredWindows(sub),
    ageText: sub.stale ? `${formatAge(sub.fetchedAt, now)} \xB7 last reading` : "",
    hover: hoverDetail(sub, now),
    tone: toneFor(
      Math.min(outer ? weeklyRemaining : 100, shortVisible && inner ? shortRemaining : 100),
      weeklyExhausted || outer?.limited === true || shortVisible && inner?.limited === true
    ),
    peakBadge: peakBadge(sub.peak),
    ...sub.peak ? { peakSummary: sub.peak } : {}
  };
}
function hubCards(snapshot, now) {
  if (!snapshot) return [];
  const cards = [];
  for (const id of ["zai", "go", "gpt", "claude"]) {
    const sub = snapshot.subscriptions.find((candidate) => candidate.id === id);
    const card = sub ? cardFor(sub, now) : null;
    if (card) cards.push(card);
  }
  return cards;
}
function unavailableLines(snapshot) {
  if (!snapshot) return [];
  const lines = [];
  for (const sub of snapshot.subscriptions) {
    if (sub.id !== "gpt" && sub.id !== "zai" && sub.id !== "go" && sub.id !== "claude") continue;
    if (sub.status === "ok" && (ringWindows(sub.windows).outer || ringWindows(sub.windows).inner)) continue;
    const transient = /temporarily|stale/.test(sub.error ?? "");
    const suffix = transient ? "temporarily unavailable" : "unavailable";
    if (sub.id === "gpt") {
      lines.push({
        text: `GPT quota ${suffix}`,
        tooltip: transient ? "Could not load ChatGPT / Codex quota right now; try again after the cooldown" : "Check that Codex CLI is installed and signed in with ChatGPT"
      });
    } else if (sub.id === "claude") {
      lines.push({
        text: `Claude quota ${suffix}`,
        tooltip: transient ? "Claude Code statusLine reading is stale or unavailable; Claude models fall back to explicit unknown quota" : "Enable claudeUsage for this folder and configure the opt-in Claude Code statusLine bridge"
      });
    } else {
      lines.push({
        text: `${sub.id === "go" ? "Go" : "Z.AI"} quota ${suffix}`,
        tooltip: transient ? "Could not load quota right now; try again after the cooldown" : "No current quota reading"
      });
    }
  }
  return lines;
}
function hubHeaderText(snapshot, now) {
  if (snapshot === null) return "Model Hub \xB7 Loading\u2026";
  const cards = hubCards(snapshot, now);
  const useful = snapshot.subscriptions.filter((sub) => sub.status === "ok" && sub.fetchedAt > 0);
  if (useful.length === 0) return "Model Hub \xB7 No quota reading";
  const newest = Math.max(...useful.map((sub) => sub.fetchedAt));
  const suffix = cards.length > 0 && cards.every((card) => card.stale) ? " \xB7 last reading" : "";
  return `Model Hub \xB7 ${formatAge(newest, now)}${suffix}`;
}
function cardShortName(card) {
  return card.id === "zai" ? "Z.AI" : card.id === "go" ? "Go" : card.id === "gpt" ? "GPT" : card.id === "claude" ? "Claude" : card.name;
}
function hubPillText(snapshot, now) {
  if (snapshot === null) return "Loading\u2026";
  const cards = hubCards(snapshot, now);
  if (cards.length === 0) return "Quota unavailable";
  return cards.map((card) => {
    const short = cardShortName(card);
    const values = [
      card.weeklyPresent ? card.weeklyRemaining : null,
      card.shortVisible ? card.shortRemaining : null,
      card.monthlyRemaining
    ].filter((value) => value !== null);
    return `${short} ${Math.round(Math.min(...values, 100))}%${card.peakBadge ? ` (${card.peakBadge})` : ""}`;
  }).join(" \xB7 ");
}
function neutralReasonText(reason) {
  switch (reason) {
    case "loading":
      return "loading usage\u2026";
    case "excluded":
      return "current model subscription excluded by policy";
    case "unavailable":
      return "current model quota unavailable";
    case "no-reading":
      return "no quota window for current model";
    default:
      return "no subscription mapped to current model";
  }
}
function hubFocus(snapshot, now, model, options = {}) {
  const subscriptionIDs = subscriptionsForModel(model, options);
  if (subscriptionIDs.length === 0) {
    return { reason: "unmapped", card: null, subscriptionIDs, neutral: true };
  }
  if (snapshot === null) {
    return { reason: "loading", card: null, subscriptionIDs, neutral: true };
  }
  const cards = hubCards(snapshot, now);
  for (const id of subscriptionIDs) {
    const card = cards.find((candidate) => candidate.id === id);
    if (card) return { reason: "focused", card, subscriptionIDs, neutral: false };
  }
  let excluded = false;
  let readable = false;
  for (const id of subscriptionIDs) {
    const sub = snapshot.subscriptions.find((candidate) => candidate.id === id);
    if (!sub) continue;
    if (/excluded/i.test(sub.error ?? "")) excluded = true;
    if (sub.status === "ok" && (sub.windows ?? []).length > 0) readable = true;
  }
  const reason = excluded ? "excluded" : readable ? "no-reading" : "unavailable";
  return { reason, card: null, subscriptionIDs, neutral: true };
}
function focusSummary(card) {
  const candidates = [];
  if (card.weeklyPresent) candidates.push({ label: card.weeklyLabel, value: card.weeklyRemaining });
  if (card.shortVisible) candidates.push({ label: card.shortLabel, value: card.shortRemaining });
  if (candidates.length === 0) {
    return card.monthlyRemaining !== null ? `Monthly ${Math.round(card.monthlyRemaining)}%` : "quota unavailable";
  }
  const tightest = candidates.reduce((best, next) => next.value < best.value ? next : best);
  return `${tightest.label} ${Math.round(tightest.value)}%`;
}
function focusedPillText(card) {
  const values = [
    card.weeklyPresent ? card.weeklyRemaining : null,
    card.shortVisible ? card.shortRemaining : null,
    card.monthlyRemaining
  ].filter((value2) => value2 !== null);
  const value = values.length > 0 ? Math.round(Math.min(...values, 100)) : 0;
  return `${cardShortName(card)} ${value}%${card.peakBadge ? ` (${card.peakBadge})` : ""}`;
}
var init_hubFormat = __esm({
  "hubFormat.ts"() {
    "use strict";
    init_hubDisplay();
    init_usage();
  }
});

// gui/src/hubViews.ts
function resolveHubFocus(hub, now, options) {
  return options.focus ?? hubFocus(hub, now, options.model, { providerIDs: options.providerIDs, mapping: options.mapping });
}
function rings(ui2, card, size) {
  const inner = Math.round(size * 0.34) * 2;
  const inset = (size - inner) / 2;
  return ui2.box({ w: size, h: size, opacity: card.stale ? 0.55 : 1 }, [
    ...card.weeklyPresent ? [ui2.progressCircle({ size, strokeWidth: 1.05, percentage: card.weeklyRemaining, progress: WEEK, track: "surface-3" })] : [],
    // Weekly exhausted: no inner ring at all (not an unavailable/empty ring).
    ...card.shortVisible ? [ui2.progressCircle({
      size: inner,
      strokeWidth: 1.45,
      percentage: card.shortRemaining,
      progress: SHORT,
      track: "surface-3",
      pin: { left: inset, top: inset }
    })] : []
  ]);
}
function amount(ui2, value, pace) {
  const urgent = pace === "limited" || value !== null && value < 25;
  return ui2.text(value === null ? "\u2014" : `${Math.round(value)}%${pace === "ahead" ? " \u2191" : ""}`, {
    size: 13,
    tabular: true,
    weight: "medium",
    textAlign: "center",
    h: 20,
    color: urgent ? "status-danger" : value === null ? "text-weaker" : "text-chrome"
  });
}
function shortAmount(ui2, card) {
  if (card.shortSuppressed) {
    return ui2.text("", { size: 13, tabular: true, h: 20, textAlign: "center" });
  }
  return amount(ui2, card.shortVisible ? card.shortRemaining : null, card.shortPace);
}
function comparison(ui2, cards, narrow) {
  const monthly = cards.some((card) => card.monthlyRemaining !== null);
  const size = narrow ? 56 : cards.length > 2 ? 72 : 80;
  const width = Math.floor(((narrow ? 300 : 400) - 32 - 80) / cards.length);
  const windowLabel = (text, fill) => ui2.row({ gap: 6, h: 20, align: "center" }, [
    ui2.box({ w: 7, h: 7, radius: 4, fill }, []),
    ui2.text(text, LABEL)
  ]);
  const labels = ui2.col({ w: 80, gap: 6, pt: size + 6 }, [
    ui2.text("Remaining", { ...LABEL, h: 20, size: 11 }),
    windowLabel("Weekly", WEEK),
    windowLabel("5h", SHORT),
    ...monthly ? [windowLabel("Monthly", "surface-4")] : []
  ]);
  return ui2.row({ align: "start", justify: "center" }, [
    labels,
    ...cards.map((card) => {
      const name = card.id === "zai" ? "Z.AI" : card.id === "go" ? "Go" : card.id === "gpt" ? "GPT" : card.id === "claude" ? "Claude" : card.name;
      const label = card.peakBadge ? `${name} \xB7 ${card.peakBadge}` : name;
      return ui2.col({ key: `model-hub-${card.id}`, w: width, gap: 6, help: card.hover }, [
        ui2.row({ justify: "center" }, [rings(ui2, card, size)]),
        ui2.text(label, { ...NAME, h: 20 }),
        amount(ui2, card.weeklyPresent ? card.weeklyRemaining : null, card.weeklyPace),
        shortAmount(ui2, card),
        ...monthly ? [amount(ui2, card.monthlyRemaining)] : [],
        ...card.ageText ? [ui2.text(card.ageText, { ...SUBTITLE, textAlign: "center", wrap: true })] : []
      ]);
    })
  ]);
}
function buildHubHeaderItem(ui2, hub, now, input) {
  const focus = resolveHubFocus(hub, now, input);
  const card = focus.card;
  let hover;
  let label;
  const children = [];
  if (card) {
    hover = `${card.hover}${card.ageText ? `
${card.ageText}` : ""}`;
    label = `Model Hub \xB7 ${card.name} \xB7 ${hover.replace(/\n/g, " \xB7 ")}`;
    children.push(rings(ui2, card, 28));
    if (!input.compact) {
      children.push(ui2.text(focusSummary(card), {
        size: 12,
        tabular: true,
        noWrap: true,
        color: toneColor(card.tone)
      }));
    }
  } else {
    const reason = neutralReasonText(focus.reason);
    hover = `Model Hub \xB7 ${reason}`;
    label = hover;
    children.push(ui2.text("Model Hub", { size: 12, color: "text-weaker", noWrap: true }));
  }
  return ui2.row({ align: "center" }, [
    ui2.row(
      {
        key: input.key,
        gap: 6,
        px: 8,
        h: input.compact ? 28 : 32,
        radius: 6,
        align: "center",
        hover: "surface-hover",
        press: "surface-press",
        role: "button",
        focusable: true,
        label,
        help: hover,
        onPress: input.open
      },
      children
    )
  ]);
}
function buildHubDetails(ui2, model, now, input) {
  const hub = model.hub();
  const cards = hubCards(hub, now);
  const muted = unavailableLines(hub);
  const refreshing = model.refreshing() || model.hubRefreshing();
  const cooldown = Math.max(0, model.cooldownSeconds());
  const initialFailure = hub !== null && cards.length === 0 && muted.length === 0;
  const retryNote = model.hubRefreshError() !== void 0 ? "Last refresh failed" : null;
  const layout = cards.length ? comparison(ui2, cards, !!input.narrow) : null;
  const emptyState = hub === null ? ui2.row({ gap: 8, align: "center" }, [ui2.loader({ size: 16 }), ui2.text("Loading usage\u2026", SUBTITLE)]) : initialFailure ? ui2.text("Usage temporarily unavailable", { size: 12, color: "text-weaker", wrap: true }) : null;
  const buttonText = cooldown > 0 ? `Retry in ${cooldown}s` : initialFailure || retryNote !== null ? "Retry" : "Refresh";
  return ui2.box(input.narrow ? { ...CARD, w: 300, maxW: 300 } : CARD, [
    ui2.col({ pad: 14, gap: 14 }, [
      ui2.row({ align: "center", justify: "between" }, [
        ui2.text("Model Hub", TITLE),
        ...cards.length ? [ui2.text(hubHeaderText(hub, now).replace(/^Model Hub · /, ""), SUBTITLE)] : []
      ]),
      ...layout ? [layout] : [],
      ...emptyState ? [emptyState] : [],
      ui2.row({ justify: "between", align: "center" }, [
        ui2.col({ grow: 1, gap: 2 }, [
          ...muted.map(
            (line, index) => ui2.text(line.text, { key: `model-hub-muted-${index}`, size: 11, color: "text-weaker", wrap: true, help: line.tooltip })
          ),
          ...retryNote && cards.length > 0 ? [ui2.text(retryNote, SUBTITLE)] : []
        ]),
        ui2.button({
          key: "model-hub-refresh",
          text: buttonText,
          variant: "ghost",
          size: "small",
          loading: refreshing,
          disabled: cooldown > 0,
          help: cooldown > 0 ? "Waiting before the next retry" : void 0,
          onPress: () => void model.refreshHub(true, input.at)
        })
      ])
    ])
  ]);
}
function buildHubPillView(hub, now, model, options = {}) {
  const focus = resolveHubFocus(hub, now, { ...options, model });
  if (focus.card) {
    const card = focus.card;
    return {
      icon: "ring",
      tone: card.tone,
      label: focusedPillText(card),
      title: `Model Hub \xB7 ${card.name} \xB7 ${focusSummary(card)}`
    };
  }
  return {
    icon: "ring",
    label: "Model Hub",
    title: `Model Hub \xB7 ${neutralReasonText(focus.reason)}`
  };
}
var CARD, TITLE, SUBTITLE, NAME, LABEL, WEEK, SHORT;
var init_hubViews = __esm({
  "gui/src/hubViews.ts"() {
    "use strict";
    init_hubFormat();
    CARD = { w: 400, maxW: 400, radius: 12, border: "border-weak", fill: "surface-1", shadow: "floating" };
    TITLE = { size: 13, weight: "semibold", color: "text-chrome" };
    SUBTITLE = { size: 11, color: "text-weaker" };
    NAME = { size: 12, weight: "medium", color: "text-chrome", textAlign: "center", noWrap: true };
    LABEL = { size: 12, color: "text-muted", noWrap: true };
    WEEK = "status-info";
    SHORT = "status-success";
  }
});

// gui/src/model.ts
function nextClientBackoff(failures, now) {
  const count = Math.max(1, failures);
  return { failures: count, nextAt: now + Math.min(CLIENT_BACKOFF_MAX_MS, CLIENT_BACKOFF_INITIAL_MS * Math.pow(2, count - 1)) };
}
function isSnapshot(value) {
  if (typeof value !== "object" || value === null) return false;
  const record = value;
  return typeof record.ok === "boolean" && typeof record.level === "string" && Array.isArray(record.windows) && typeof record.fetchedAt === "number";
}
function isHubSnapshot(value) {
  if (typeof value !== "object" || value === null) return false;
  const record = value;
  return typeof record.ok === "boolean" && Array.isArray(record.subscriptions) && typeof record.fetchedAt === "number";
}
function isWarning(value) {
  if (typeof value !== "object" || value === null) return false;
  const record = value;
  return (record.kind === "warning" || record.kind === "restored") && typeof record.title === "string" && typeof record.message === "string";
}
function messageOf(error) {
  if (typeof error === "object" && error !== null && "message" in error) return String(error.message);
  return String(error);
}
function createUsageModel(ctx, hooks) {
  const Server = ctx.GetService("Server");
  const System = ctx.GetService("System");
  const changed = ctx.CreateSignal();
  const clock = ctx.CreateSignal();
  let snapshot = null;
  let hub = null;
  let inFlight = 0;
  let hubInFlight = 0;
  let refreshError;
  let hubRefreshError;
  let legacyBackoff = { failures: 0, nextAt: 0 };
  let hubBackoff = { failures: 0, nextAt: 0 };
  const surfaces = {};
  let ask;
  let chase;
  let chaseTimer;
  let cadenceTimer;
  let disposed = false;
  const shown = () => Object.keys(surfaces).length > 0;
  const legacyShown = () => Object.keys(surfaces).some((surface) => surface === "legacy-header" || surface === "legacy-pill");
  const hubShown = () => Object.keys(surfaces).some((surface) => surface === "hub-header" || surface === "hub-pill");
  const cooldownSeconds = () => Math.max(0, Math.ceil((hubBackoff.nextAt - System.Now()) / 1e3));
  function cancel(handle) {
    if (handle === void 0) return;
    try {
      task.cancel(handle);
    } catch {
    }
  }
  async function pause(seconds) {
    try {
      await task.wait(seconds);
    } catch {
    }
  }
  function accept(next) {
    const replaced = snapshot === null || next.fetchedAt >= snapshot.fetchedAt;
    if (replaced) snapshot = next;
    changed.Fire();
    if (replaced) reschedule();
  }
  async function refresh(force, at = ask) {
    const started = System.Now();
    if (started < legacyBackoff.nextAt) return;
    inFlight += 1;
    changed.Fire();
    try {
      for (let attempt = 0; ; attempt++) {
        let answer;
        try {
          answer = await Server.RpcAsync(RPC_ID, RPC_GET_USAGE, { force }, at === void 0 ? {} : at);
        } catch (error) {
          answer = { ok: false, status: 0, text: "", error: messageOf(error) };
        }
        if (disposed) return;
        const output = answer.json === void 0 ? void 0 : answer.json.output;
        if (answer.ok && isSnapshot(output)) {
          refreshError = void 0;
          legacyBackoff = { failures: 0, nextAt: 0 };
          accept(output);
          return;
        }
        if (!isRpcUnavailable(answer) || attempt >= UNAVAILABLE_RETRY_S.length) {
          legacyBackoff = nextClientBackoff(legacyBackoff.failures + 1, System.Now());
          if (snapshot?.ok !== true) accept(errorSnapshot(rpcFailureMessage(answer), System.Now(), ""));
          else {
            refreshError = rpcFailureMessage(answer);
            changed.Fire();
          }
          return;
        }
        await pause(UNAVAILABLE_RETRY_S[attempt]);
        if (disposed) return;
      }
    } finally {
      inFlight -= 1;
      if (!disposed) changed.Fire();
    }
  }
  function acceptHub(next) {
    hub = next;
    hubRefreshError = void 0;
    changed.Fire();
  }
  async function refreshHub(force, at = ask) {
    const started = System.Now();
    if (started < hubBackoff.nextAt) return;
    hubInFlight += 1;
    changed.Fire();
    try {
      for (let attempt = 0; ; attempt++) {
        let answer;
        try {
          answer = await Server.RpcAsync(RPC_ID, RPC_GET_HUB, { force }, at === void 0 ? {} : at);
        } catch (error) {
          answer = { ok: false, status: 0, text: "", error: messageOf(error) };
        }
        if (disposed) return;
        const output = answer.json === void 0 ? void 0 : answer.json.output;
        if (answer.ok && isHubSnapshot(output)) {
          hubRefreshError = void 0;
          hubBackoff = { failures: 0, nextAt: 0 };
          acceptHub(output);
          return;
        }
        if (!isRpcUnavailable(answer) || attempt >= UNAVAILABLE_RETRY_S.length) {
          hubBackoff = nextClientBackoff(hubBackoff.failures + 1, System.Now());
          if (hub === null) acceptHub({ ok: false, subscriptions: [], fetchedAt: 0, error: rpcFailureMessage(answer) });
          else {
            hubRefreshError = rpcFailureMessage(answer);
            changed.Fire();
          }
          return;
        }
        await pause(UNAVAILABLE_RETRY_S[attempt]);
        if (disposed) return;
      }
    } finally {
      hubInFlight -= 1;
      if (!disposed) changed.Fire();
    }
  }
  function fireChase() {
    chaseTimer = void 0;
    if (disposed || chase === void 0) return;
    chase.asks += 1;
    const followUp = RESET_CHASE_S[chase.asks];
    chase.due = followUp === void 0 ? void 0 : System.Now() + followUp * 1e3;
    void refresh(true);
  }
  function reschedule() {
    cancel(chaseTimer);
    chaseTimer = void 0;
    if (!shown() || !legacyShown()) return;
    const current = snapshot;
    if (current === null || !current.ok) return;
    const now = System.Now();
    const watched = chase === void 0 ? void 0 : current.windows.find((window) => window.id === chase?.id);
    if (chase !== void 0 && (watched === void 0 || windowCycleKey(watched) !== chase.cycle)) chase = void 0;
    if (chase === void 0) {
      const pending = pendingReset(current.windows, current.fetchedAt, now);
      if (pending === void 0) return;
      chase = { id: pending.window.id, cycle: windowCycleKey(pending.window), asks: 0, due: now + pending.delayMs };
    }
    if (chase.due === void 0) return;
    chaseTimer = task.delay(Math.max(0, chase.due - now) / 1e3, fireChase);
  }
  function syncCadence() {
    if (!shown()) {
      cancel(cadenceTimer);
      cadenceTimer = void 0;
      return;
    }
    if (cadenceTimer !== void 0) return;
    cadenceTimer = task.delay(PERIODIC_REFRESH_S, () => {
      cadenceTimer = void 0;
      if (disposed || !shown()) return;
      if (legacyShown()) void refresh(false);
      if (hubShown()) void refreshHub(false);
      syncCadence();
    });
  }
  function show(surface, key, at) {
    const current = surfaces[surface];
    surfaces[surface] = { key, at };
    if (current !== void 0 && current.key === key) return;
    ask = at;
    syncCadence();
    reschedule();
    const reading = at;
    const isHub = surface === "hub-header" || surface === "hub-pill";
    task.defer(() => {
      if (disposed || !shown()) return;
      if (isHub) void refreshHub(false, reading);
      else void refresh(false, reading);
    });
  }
  function hide(surface) {
    const wasShown = shown();
    if (surface === void 0) {
      for (const key of Object.keys(surfaces)) delete surfaces[key];
    } else delete surfaces[surface];
    if (wasShown === shown()) return;
    syncCadence();
    reschedule();
  }
  Server.OnEvent(EVENT_PREFIX).Connect((event) => {
    if (event.type === EVENT_PREFIX + "updated") {
      if (!isSnapshot(event.data)) return;
      const server = ask?.server;
      if (server !== void 0 && event.serverId !== server) return;
      if (event.data.ok) refreshError = void 0;
      accept(event.data);
    } else if (event.type === EVENT_HUB_UPDATED) {
      if (!isHubSnapshot(event.data)) return;
      const server = ask?.server;
      if (server !== void 0 && event.serverId !== server) return;
      acceptHub(event.data);
    } else if (event.type === EVENT_PREFIX + "warning" && isWarning(event.data)) {
      hooks.onWarning(event.data);
    }
  });
  Server.Connected.Connect((up) => {
    if (!up || disposed) return;
    changed.Fire();
    if (shown()) {
      if (legacyShown()) void refresh(false);
      if (hubShown()) void refreshHub(false);
    }
  });
  task.spawn(async () => {
    while (!disposed) {
      await pause(CLOCK_TICK_S);
      if (!disposed && shown()) clock.Fire();
    }
  });
  ctx.Disposing.Connect(() => {
    disposed = true;
    cancel(chaseTimer);
    cancel(cadenceTimer);
  });
  return {
    changed,
    clock,
    snapshot: () => snapshot,
    hub: () => hub,
    refreshing: () => inFlight > 0,
    refreshError: () => refreshError,
    hubRefreshError: () => hubRefreshError,
    hubRefreshing: () => hubInFlight > 0,
    cooldownSeconds,
    refreshHub,
    show,
    hide,
    shown,
    refresh,
    accept
  };
}
var RPC_ID, RPC_GET_USAGE, RPC_GET_HUB, EVENT_PREFIX, EVENT_HUB_UPDATED, PERIODIC_REFRESH_S, CLOCK_TICK_S, UNAVAILABLE_RETRY_S, CLIENT_BACKOFF_INITIAL_MS, CLIENT_BACKOFF_MAX_MS, RESET_CHASE_S;
var init_model = __esm({
  "gui/src/model.ts"() {
    "use strict";
    init_usage();
    RPC_ID = "zai.usage";
    RPC_GET_USAGE = "getUsage";
    RPC_GET_HUB = "getHub";
    EVENT_PREFIX = "rpc.zai.usage.";
    EVENT_HUB_UPDATED = EVENT_PREFIX + "hubUpdated";
    PERIODIC_REFRESH_S = 5 * 60;
    CLOCK_TICK_S = 30;
    UNAVAILABLE_RETRY_S = [1, 2, 4, 8];
    CLIENT_BACKOFF_INITIAL_MS = 3e4;
    CLIENT_BACKOFF_MAX_MS = 15 * 6e4;
    RESET_CHASE_S = [15, 45, 120];
  }
});

// gui/src/setup.ts
var setup_exports = {};
__export(setup_exports, {
  setup: () => setup
});
function setup(ctx, ui2) {
  const Layout = ctx.GetService("Layout");
  const Sessions = ctx.GetService("Sessions");
  const Composer = ctx.GetService("Composer");
  const Popover = ctx.GetService("Popover");
  const Toast = ctx.GetService("Toast");
  const I18n = ctx.GetService("I18n");
  const System = ctx.GetService("System");
  const providerIDs = ctx.options?.providerIDs;
  const mapping = readSubscriptionMapping(ctx.options);
  const model = createUsageModel(ctx, {
    onWarning: (warning) => {
      const restored = warning.kind === "restored";
      Toast.Show({
        title: warning.title,
        description: warning.message,
        variant: restored ? "success" : "default",
        ...restored ? {} : { icon: "circle-exclamation" }
      });
    }
  });
  function routed() {
    const session = Sessions.Routed();
    return session === null || session === void 0 ? void 0 : session;
  }
  function modelOf(sessionId) {
    const session = routed();
    if (session !== void 0 && session.id === sessionId) {
      const active = Composer.Model();
      if (active !== null && active !== void 0) {
        return { providerId: active.providerId, modelId: active.modelId, variant: active.variant ?? null };
      }
    }
    const record = Sessions.Get(sessionId);
    if (record === void 0 || record === null) return void 0;
    return { providerId: record.providerId, modelId: record.modelId };
  }
  function modelKey(sessionId) {
    const active = modelOf(sessionId);
    if (active === void 0) return "";
    return `${active.providerId ?? ""}/${active.modelId ?? ""}#${active.variant ?? ""}`;
  }
  function askFor(sessionId, directory) {
    const session = Sessions.Get(sessionId);
    return { directory: directory ?? session?.directory, server: session?.serverId };
  }
  function headerOnScreen(sessionId, active) {
    return sessionId !== void 0 && active === true && !Layout.Narrow();
  }
  let headerDrawn = false;
  function closeHubIfGone() {
    if (!Popover.IsOpen(HUB_POPOVER_ID)) return;
    const session = routed();
    const hangs = session !== void 0 && headerDrawn && !Layout.Narrow();
    if (!hangs) Popover.Close();
  }
  model.changed.Connect(closeHubIfGone);
  Sessions.RoutedChanged.Connect(closeHubIfGone);
  let lastGate;
  let lastRoute;
  const gating = ctx.CreateSignal();
  function regate() {
    const session = routed();
    const route = session?.id;
    if (route !== lastRoute) {
      const firstRoute = lastRoute === void 0;
      lastRoute = route;
      if (!firstRoute) {
        model.hide();
        headerDrawn = false;
        closeHubIfGone();
      }
    }
    const gate = session === void 0 ? "" : `${route}:${modelKey(session.id)}:${session.directory}`;
    if (gate === lastGate) return;
    lastGate = gate;
    gating.Fire();
    closeHubIfGone();
  }
  Sessions.RoutedChanged.Connect(regate);
  Sessions.Changed.Connect(regate);
  Composer.PickerChanged.Connect(regate);
  ctx.AddSlot({
    id: "model-hub",
    at: "session.header",
    // After the app's own context indicator (order 10).
    order: 20,
    render: (view, props) => {
      const sessionId = props.sessionId;
      if (sessionId === void 0 || !headerOnScreen(sessionId, props.active)) {
        headerDrawn = false;
        model.hide("hub-header");
        task.defer(closeHubIfGone);
        return null;
      }
      const at = askFor(sessionId, props.directory);
      model.show("hub-header", `${sessionId}:${at.directory ?? ""}`, at);
      headerDrawn = true;
      const key = `model-hub-${sessionId}`;
      const version = `${props.compact === true}:${modelKey(sessionId)}:${model.changed.Version()}:${model.clock.Version()}:${I18n.Locale().id}`;
      return view.Memo(
        `${key}:item`,
        version,
        () => buildHubHeaderItem(ui2, model.hub(), System.Now(), {
          key,
          compact: props.compact === true,
          model: modelOf(sessionId),
          providerIDs,
          mapping,
          open: () => Popover.Toggle({
            id: HUB_POPOVER_ID,
            anchorKey: key,
            triggerKey: key,
            side: "bottom",
            align: "end",
            data: { directory: at.directory, server: at.server, narrow: Layout.Narrow() }
          })
        })
      );
    }
  });
  ctx.AddPopover({
    id: HUB_POPOVER_ID,
    title: "Model Hub",
    width: 400,
    render: (view, popoverProps) => {
      const data = popoverProps.data;
      const at = data === void 0 ? void 0 : { directory: data.directory, server: data.server };
      const version = `${model.changed.Version()}:${model.clock.Version()}:${at?.directory ?? ""}:${at?.server ?? ""}:${data?.narrow === true}:${I18n.Locale().id}`;
      return view.Memo(
        "model-hub-popover",
        version,
        () => buildHubDetails(ui2, model, System.Now(), { at, narrow: data?.narrow === true })
      );
    }
  });
  function hubPillOnScreen(sessionId) {
    return sessionId !== void 0 && Layout.Narrow();
  }
  ctx.AddComposerPill({
    id: "model-hub",
    show: (props) => {
      if (!hubPillOnScreen(props.sessionId)) {
        model.hide("hub-pill");
        return void 0;
      }
      const sessionId = props.sessionId;
      const at = askFor(sessionId, props.directory);
      model.show("hub-pill", `${sessionId}:${at.directory ?? ""}`, at);
      return buildHubPillView(model.hub(), System.Now(), modelOf(sessionId), { providerIDs, mapping });
    },
    renderMenu: (view, props) => {
      const at = askFor(props.sessionId, props.directory);
      const version = `${model.changed.Version()}:${model.clock.Version()}:${at.directory ?? ""}:${at.server ?? ""}:${I18n.Locale().id}`;
      return view.Memo("model-hub-pill-menu", version, () => buildHubDetails(ui2, model, System.Now(), { at, narrow: true }));
    }
  });
  ctx.AddCommand({
    id: "dashboard",
    title: "Model Hub: dashboard",
    group: "Model Hub",
    bind: "mod+shift+u",
    slash: { name: "model-hub" },
    run: async () => {
      const cooldown = model.cooldownSeconds();
      if (cooldown > 0) {
        Toast.Show({ title: "Model Hub", description: `Try again in ${cooldown}s`, variant: "default" });
        return;
      }
      await model.refreshHub(true);
      const latest = model.hub();
      if (latest === null) {
        Toast.Show({ title: "Model Hub", description: "Loading usage\u2026", variant: "default" });
        return;
      }
      Toast.Show({
        title: "Model Hub",
        description: hubPillText(latest, System.Now()),
        variant: latest.ok === true ? "success" : "default"
      });
    }
  });
}
var HUB_POPOVER_ID;
var init_setup = __esm({
  "gui/src/setup.ts"() {
    "use strict";
    init_hubFormat();
    init_hubDisplay();
    init_hubViews();
    init_model();
    HUB_POPOVER_ID = "model-hub";
  }
});

// gui/src/init.ts
var plugin = require("@opencode/plugin");
var ui = require("@opencode/ui");
var { setup: setup2 } = (init_setup(), __toCommonJS(setup_exports));
module.exports = plugin.defineWindow((ctx) => setup2(ctx, ui));
