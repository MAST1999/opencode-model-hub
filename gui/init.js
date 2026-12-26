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
function isSameDay(left, right) {
  return left.getFullYear() === right.getFullYear() && left.getMonth() === right.getMonth() && left.getDate() === right.getDate();
}
function formatResetWith(names, resetAt, now = Date.now()) {
  if (resetAt <= now) return "now";
  const date = new Date(resetAt);
  const currentDate = new Date(now);
  const time = names.clock(resetAt);
  if (isSameDay(date, currentDate)) return time;
  if (resetAt - now < 7 * 864e5) return `${names.weekday(resetAt)} ${time}`;
  return `${names.date(resetAt)} ${time}`;
}
function formatAge(epochMs, now = Date.now()) {
  const seconds = Math.max(0, Math.round((now - epochMs) / 1e3));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return `${hours}h ago`;
}
function remainingTone(remainingPercent) {
  if (remainingPercent >= 50) return "success";
  if (remainingPercent >= 25) return "warning";
  return "error";
}
function tightestWindow(windows) {
  let best;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const window of windows) {
    const rank = window.kind === "coding" ? 0 : 1;
    if (best === void 0 || rank < bestRank || rank === bestRank && window.usedPercent > best.usedPercent) {
      best = window;
      bestRank = rank;
    }
  }
  return best;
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
function peakStatus(now = Date.now()) {
  const beijing = new Date(now + SGT_OFFSET_MS);
  const day = beijing.getUTCDay();
  const hour = beijing.getUTCHours();
  const peak = day >= 1 && day <= 5 && hour >= 14 && hour < 18;
  return { peak, label: peak ? "peak 1\xD7" : "off-peak 0.5\xD7" };
}
function windowCycleKey(window) {
  return window.resetAt === null ? "" : String(window.resetAt);
}
var WEEKDAYS, DEFAULT_PROVIDER_IDS, WIDGET_PROVIDER_SUBSTRINGS, RESET_SETTLE_MS, SGT_OFFSET_MS, DEFAULT_WARN_THRESHOLDS, DEFAULT_WARN_THRESHOLD, TARGET_LOOKBACK_MS, STALE_STATE_MS;
var init_usage = __esm({
  "usage.ts"() {
    "use strict";
    WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    DEFAULT_PROVIDER_IDS = ["zai-coding-plan", "zhipuai-coding-plan"];
    WIDGET_PROVIDER_SUBSTRINGS = ["zai-coding", "zhipu"];
    RESET_SETTLE_MS = 3e3;
    SGT_OFFSET_MS = 8 * 36e5;
    DEFAULT_WARN_THRESHOLDS = [40, 60, 90];
    DEFAULT_WARN_THRESHOLD = DEFAULT_WARN_THRESHOLDS[0];
    TARGET_LOOKBACK_MS = 24 * 36e5;
    STALE_STATE_MS = 7 * 864e5;
  }
});

// hub.ts
function clampPercent(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}
function isShortWindow(id) {
  return id === "5h" || id === "rolling" || /^\d+h$/.test(id);
}
function isWeeklyWindow(id) {
  return id === "weekly" || /^\d+d$/.test(id);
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
function ringWindows(windows) {
  const coding = windows.filter((window) => window.kind === "coding" && !window.displayOnly);
  const outer = coding.find((window) => window.id === "weekly") ?? coding.find((window) => isWeeklyWindow(window.id)) ?? null;
  const inner = coding.find((window) => window.id === "5h" || window.id === "rolling") ?? coding.find((window) => isShortWindow(window.id)) ?? null;
  return { outer, inner };
}
function requiredWindowIDs(subscriptionID) {
  return subscriptionID === "go" ? ["5h", "weekly", "monthly"] : ["5h", "weekly"];
}
function hasRequiredWindows(subscription) {
  return requiredWindowIDs(subscription.id).every(
    (needed) => subscription.windows.some(
      (window) => (needed === "5h" ? isShortWindow(window.id) : window.id === needed) && window.kind !== "mcp" && !window.displayOnly && window.resetAt !== null
    )
  );
}
function ringGlyph(remainingPercent) {
  const value = clampPercent(remainingPercent);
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
var HOUR_MS, DAY_MS, MAX_HISTORY_AGE_MS, RECENT_RATE_LOOKBACK_MS, MIN_RATE_SPAN_MS;
var init_hub = __esm({
  "hub.ts"() {
    "use strict";
    init_usage();
    HOUR_MS = 36e5;
    DAY_MS = 24 * HOUR_MS;
    MAX_HISTORY_AGE_MS = 7 * DAY_MS;
    RECENT_RATE_LOOKBACK_MS = 2 * HOUR_MS;
    MIN_RATE_SPAN_MS = 5 * 6e4;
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
function hoverDetail(sub, now) {
  const lines = [sub.name];
  for (const window of sub.windows) {
    if (window.displayOnly || window.kind === "mcp" || sub.id === "zai" && window.id === "monthly") continue;
    lines.push(`${window.label || window.id} ${pct(window.limited ? 0 : window.remainingPercent)} \xB7 ${countdown(window.resetAt, now)} \xB7 ${paceWords(window.pace)}`);
  }
  const binding = sub.windows.filter((w) => !w.displayOnly && w.kind === "coding").sort((a, b) => a.remainingPercent - b.remainingPercent)[0];
  if (binding) {
    const rates = rateHoverLine(binding, now);
    if (rates) lines.push(rates);
  }
  if (sub.windows.some((w) => !w.displayOnly && w.rollingUncertainty)) lines.push("5h rolling window, estimate only");
  if (!hasRequiredWindows(sub)) lines.push("Partial quota: some windows were not reported");
  return lines.join("\n");
}
function cardFor(sub, now) {
  if (sub.status !== "ok") return null;
  const { outer, inner } = ringWindows(sub.windows);
  if (!outer && !inner) return null;
  const weeklyRemaining = outer ? outer.limited ? 0 : outer.remainingPercent : 0;
  const shortRemaining = inner ? inner.limited ? 0 : inner.remainingPercent : 0;
  const monthly = sub.windows.find((window) => window.id === "monthly" && !window.displayOnly);
  const monthlyTone = toneFor(monthly ? monthly.limited ? 0 : monthly.remainingPercent : null, monthly?.limited === true);
  return {
    id: sub.id,
    name: sub.name,
    weeklyRemaining,
    shortRemaining,
    weeklyPresent: outer !== null,
    shortPresent: inner !== null,
    shortLabel: inner?.label || "5h",
    weeklyCue: outer ? paceCue(outer.pace) : "\u2014",
    shortCue: inner ? paceCue(inner.pace) : "\u2014",
    weeklyPace: outer?.pace ?? "unknown",
    shortPace: inner?.pace ?? "unknown",
    rings: `${outer && weeklyRemaining !== null ? ringGlyph(weeklyRemaining) : "\xB7"}${inner && shortRemaining !== null ? ringGlyph(shortRemaining) : "\xB7"}${paceMarker(inner?.pace ?? outer?.pace ?? "unknown")}`,
    monthlyShort: monthly && sub.id === "go" ? `Monthly ${pct(monthly.limited ? 0 : monthly.remainingPercent)}` : null,
    monthlyRemaining: monthly && sub.id === "go" ? monthly.limited ? 0 : monthly.remainingPercent : null,
    monthlyTone,
    stale: sub.stale,
    partial: !hasRequiredWindows(sub),
    ageText: sub.stale ? `${formatAge(sub.fetchedAt, now)} \xB7 last reading` : "",
    hover: hoverDetail(sub, now),
    tone: toneFor(Math.min(outer ? weeklyRemaining : 100, inner ? shortRemaining : 100), outer?.limited === true || inner?.limited === true)
  };
}
function hubCards(snapshot, now) {
  if (!snapshot) return [];
  const cards = [];
  for (const id of ["zai", "go", "gpt"]) {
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
    if (sub.id !== "gpt" && sub.id !== "zai" && sub.id !== "go") continue;
    if (sub.status === "ok" && (ringWindows(sub.windows).outer || ringWindows(sub.windows).inner)) continue;
    const transient = /temporarily/.test(sub.error ?? "");
    const suffix = transient ? "temporarily unavailable" : "unavailable";
    if (sub.id === "gpt") {
      lines.push({
        text: `GPT quota ${suffix}`,
        tooltip: transient ? "Could not load ChatGPT / Codex quota right now; try again after the cooldown" : "Check that Codex CLI is installed and signed in with ChatGPT"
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
function hubPillText(snapshot, now) {
  if (snapshot === null) return "Loading\u2026";
  const cards = hubCards(snapshot, now);
  if (cards.length === 0) return "Quota unavailable";
  return cards.map((card) => {
    const short = card.name === "Z.AI Coding Plan" ? "Z.AI" : card.name === "OpenCode Go" ? "Go" : "GPT";
    const values = [
      card.weeklyPresent ? card.weeklyRemaining : null,
      card.shortPresent ? card.shortRemaining : null,
      card.monthlyRemaining
    ].filter((value) => value !== null);
    return `${short} ${Math.round(Math.min(...values, 100))}%`;
  }).join(" \xB7 ");
}
var init_hubFormat = __esm({
  "hubFormat.ts"() {
    "use strict";
    init_hub();
    init_usage();
  }
});

// gui/src/format.ts
function hostResetNames(date) {
  return {
    clock: (epochMs) => date(epochMs, "time"),
    weekday: (epochMs) => WEEKDAYS[new Date(epochMs).getDay()],
    date: (epochMs) => date(epochMs, "monthDay")
  };
}
function percent(usedPercent) {
  return String(Math.round(usedPercent));
}
function toneOf(window) {
  const tone = remainingTone(window.remainingPercent);
  return tone === "error" ? "danger" : tone;
}
function toneColor(tone) {
  if (tone === "warning") return "status-warning";
  return tone === "danger" ? "status-danger" : "status-success";
}
function resetText(names, window, now) {
  return window.resetAt === null ? "no reset time" : formatResetWith(names, window.resetAt, now);
}
function summarize(snapshot, names, now) {
  if (!snapshot.ok) return snapshot.error ?? "usage unavailable";
  return snapshot.windows.length > 0 ? snapshot.windows.map(
    (window) => `${window.label} ${percent(window.usedPercent)}% used${window.resetAt !== null ? `, resets ${formatResetWith(names, window.resetAt, now)}` : ""}`
  ).join(" \xB7 ") : "no quota windows reported";
}
function readingAge(snapshot, refreshing, now) {
  if (snapshot === null || !snapshot.ok) return void 0;
  return refreshing ? "refreshing\u2026" : formatAge(snapshot.fetchedAt, now);
}
var init_format = __esm({
  "gui/src/format.ts"() {
    "use strict";
    init_usage();
  }
});

// gui/src/hubViews.ts
function hasHubToShow(hub) {
  return hub === null || hub.subscriptions.length > 0;
}
function rings(ui2, card, size) {
  const inner = Math.round(size * 0.34) * 2;
  const inset = (size - inner) / 2;
  return ui2.box({ w: size, h: size, opacity: card.stale ? 0.55 : 1 }, [
    ...card.weeklyPresent ? [ui2.progressCircle({ size, strokeWidth: 1.05, percentage: card.weeklyRemaining, progress: WEEK, track: "surface-3" })] : [],
    ...card.shortPresent ? [ui2.progressCircle({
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
      const name = card.id === "zai" ? "Z.AI" : card.id === "gpt" ? "GPT" : card.id === "go" ? "Go" : card.name;
      return ui2.col({ key: `model-hub-${card.id}`, w: width, gap: 6, help: card.hover }, [
        ui2.row({ justify: "center" }, [rings(ui2, card, size)]),
        ui2.text(name, { ...NAME, h: 20 }),
        amount(ui2, card.weeklyPresent ? card.weeklyRemaining : null, card.weeklyPace),
        amount(ui2, card.shortPresent ? card.shortRemaining : null, card.shortPace),
        ...monthly ? [amount(ui2, card.monthlyRemaining)] : [],
        ...card.ageText ? [ui2.text(card.ageText, { ...SUBTITLE, textAlign: "center", wrap: true })] : []
      ]);
    })
  ]);
}
function buildHubHeaderItem(ui2, hub, now, input) {
  const card = hubCards(hub, now)[0];
  const hover = card ? `${card.hover}${card.ageText ? `
${card.ageText}` : ""}` : hub === null ? "Loading\u2026" : "Quota unavailable";
  const label = `Model Hub \xB7 ${hover.replace(/\n/g, " \xB7 ")}`;
  const children = card ? [
    rings(ui2, card, 28),
    ...input.compact || !card.shortPresent ? [] : [ui2.text(`5h ${Math.round(card.shortRemaining)}%`, { size: 12, tabular: true, color: "text-muted", noWrap: true })]
  ] : [ui2.text("Hub", { size: 12, color: "text-weaker", noWrap: true })];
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
function buildHubPillView(hub, now) {
  return { icon: "ring", label: hubPillText(hub, now), title: hubHeaderText(hub, now) };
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
    if (!shown()) return;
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
      void refresh(false);
      void refreshHub(false);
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
      void refresh(false);
      void refreshHub(false);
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

// gui/src/views.ts
function hasToShow(snapshot) {
  return snapshot === null || !snapshot.ok || snapshot.windows.length > 0;
}
function buildHeaderItem(ui2, snapshot, names, now, input) {
  const tightest = snapshot !== null && snapshot.ok ? tightestWindow(snapshot.windows) : void 0;
  const tone = tightest === void 0 ? void 0 : toneOf(tightest);
  const label = snapshot === null ? "Z.AI Coding Plan: loading usage\u2026" : `Z.AI Coding Plan: ${summarize(snapshot, names, now)}`;
  const hint = tightest === void 0 ? "Z.AI Coding Plan" : input.compact ? `${tightest.label} ${percent(tightest.usedPercent)}% used \xB7 ${resetText(names, tightest, now)}` : "Z.AI Coding Plan \xB7 click for details";
  const children = [];
  if (snapshot === null) {
    children.push(ui2.loader({ size: 16 }));
    if (!input.compact) children.push(ui2.text("loading usage\u2026", CHIP_TEXT, { color: "text-muted" }));
  } else if (!snapshot.ok || tightest === void 0 || tone === void 0) {
    children.push(ui2.progressCircle({ percentage: 0, ...RING, progress: "icon-weaker" }));
    if (!input.compact) children.push(ui2.text("usage unavailable", CHIP_TEXT, { color: "text-muted" }));
  } else {
    children.push(ui2.progressCircle({ percentage: tightest.usedPercent, ...RING, progress: toneColor(tone) }));
    if (input.compact) {
      children.push(ui2.text(`${percent(tightest.usedPercent)}%`, CHIP_TEXT, { color: toneColor(tone), tabular: true }));
    } else {
      children.push(
        ui2.text(tightest.label, CHIP_TEXT),
        ui2.text(`${percent(tightest.usedPercent)}% used`, CHIP_TEXT, { color: toneColor(tone), tabular: true }),
        ui2.text(`\xB7 ${resetText(names, tightest, now)}`, CHIP_TEXT, { color: "text-muted" })
      );
    }
  }
  return ui2.row({ align: "center" }, [
    ui2.row(
      {
        key: input.key,
        gap: 6,
        px: 8,
        h: 28,
        radius: 6,
        align: "center",
        hover: "surface-hover",
        press: "surface-press",
        role: "button",
        focusable: true,
        label,
        help: hint,
        onPress: input.open
      },
      children
    )
  ]);
}
function buildWindowRow(ui2, names, now, window) {
  return ui2.col({ key: `zai-usage-window-${window.id}`, gap: 2 }, [
    ui2.row({ gap: 8, align: "center" }, [
      ui2.text(window.label, { size: 12, color: "text-muted", w: 52, noWrap: true }),
      ui2.row({ grow: 1, h: 6, radius: 3, fill: "surface-4", clip: true }, [
        ui2.box({ h: 6, grow: Math.max(window.usedPercent, 1e-4), fill: toneColor(toneOf(window)) }),
        ui2.box({ h: 6, grow: Math.max(100 - window.usedPercent, 1e-4) })
      ]),
      ui2.text(`${percent(window.usedPercent)}% used`, { size: 13, weight: "medium", tabular: true })
    ]),
    ui2.row({ gap: 8 }, [
      ui2.box({ w: 52 }),
      ui2.text(`resets ${resetText(names, window, now)}`, { size: 11, color: "text-muted" })
    ])
  ]);
}
function buildDetails(ui2, model, names, now, input) {
  const latest = model.snapshot();
  const refreshing = model.refreshing();
  const refreshError = model.refreshError();
  const peak = peakStatus(now);
  const age = readingAge(latest, refreshing, now);
  const head = latest !== null && latest.ok && age !== void 0 ? `${latest.level !== "" ? `${latest.level.toUpperCase()} plan` : "coding plan"} \xB7 ${age}` : latest === null ? "loading usage\u2026" : "usage unavailable";
  const body = [];
  if (latest === null || !latest.ok) {
    body.push(ui2.text(latest?.error ?? "waiting for the first reading\u2026", FAILURE));
  } else {
    if (latest.windows.length === 0) body.push(ui2.text("no quota windows reported", NOTE));
    if (refreshError !== void 0) body.push(ui2.text(`last refresh failed: ${refreshError}`, FAILURE));
    for (const window of latest.windows) body.push(buildWindowRow(ui2, names, now, window));
  }
  const failed = latest?.ok === false || refreshError !== void 0;
  const actions = [
    ui2.button({
      key: "zai-usage-refresh",
      text: failed ? "Retry" : "Refresh",
      variant: "neutral",
      size: "small",
      loading: refreshing,
      onPress: () => void model.refresh(true, input.at)
    })
  ];
  if (input.close !== void 0) {
    const close = input.close;
    actions.push(ui2.button({ key: "zai-usage-close", text: "Close", variant: "ghost", size: "small", onPress: close }));
  }
  return ui2.box(CARD2, [
    ui2.col({ pad: 10, gap: 8 }, [
      ui2.col({ gap: 2 }, [
        ui2.text("Z.AI Coding Plan", { size: 13, weight: "medium" }),
        ui2.row({ gap: 4 }, [
          ui2.text(head, { size: 11, color: "text-muted", noWrap: true }),
          ui2.text(`\xB7 ${peak.label}`, { size: 11, color: peak.peak ? "status-warning" : "status-success", noWrap: true })
        ])
      ]),
      ...body,
      ui2.row({ gap: 8, justify: "end" }, actions)
    ])
  ]);
}
function buildPillView(snapshot, names, now) {
  if (snapshot === null) return { icon: "ring", label: "loading usage\u2026", title: "Z.AI Coding Plan: loading usage\u2026" };
  if (!snapshot.ok) return { icon: "ring", label: "usage unavailable", title: `Z.AI Coding Plan: ${snapshot.error ?? ""}` };
  const tightest = tightestWindow(snapshot.windows);
  if (tightest === void 0) return void 0;
  const label = `${tightest.label} ${percent(tightest.usedPercent)}% used \xB7 ${resetText(names, tightest, now)}`;
  return { icon: "ring", tone: toneOf(tightest), label, title: `Z.AI Coding Plan: ${label}` };
}
var CHIP_TEXT, NOTE, FAILURE, RING, CARD2;
var init_views = __esm({
  "gui/src/views.ts"() {
    "use strict";
    init_usage();
    init_format();
    CHIP_TEXT = { size: 13, noWrap: true };
    NOTE = { size: 12, color: "text-muted" };
    FAILURE = { size: 12, color: "status-danger" };
    RING = { size: 16, strokeWidth: 2 };
    CARD2 = { radius: 12, border: "border-weak", fill: "surface-1", shadow: "floating" };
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
  const names = hostResetNames((epochMs, style) => I18n.Date(epochMs, style));
  const providerIDs = widgetProviderIDs(ctx.options?.providerIDs);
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
  function providerOf(sessionId) {
    const session = routed();
    if (session !== void 0 && session.id === sessionId) {
      const model2 = Composer.Model();
      if (model2 !== null && model2 !== void 0) return model2.providerId;
    }
    return Sessions.Get(sessionId)?.providerId;
  }
  const gated = (sessionId) => matchesWidgetProvider(providerOf(sessionId), providerIDs);
  function askFor(sessionId, directory) {
    const session = Sessions.Get(sessionId);
    return { directory: directory ?? session?.directory, server: session?.serverId };
  }
  function headerOnScreen(sessionId, active) {
    return sessionId !== void 0 && active === true && !Layout.Narrow() && gated(sessionId);
  }
  function pillOnScreen(sessionId) {
    return sessionId !== void 0 && Layout.Narrow() && gated(sessionId);
  }
  let headerDrawn = false;
  function closeIfGone() {
    if (!Popover.IsOpen(POPOVER_ID)) return;
    const session = routed();
    const hangs = session !== void 0 && headerDrawn && gated(session.id) && !Layout.Narrow() && hasToShow(model.snapshot());
    if (!hangs) Popover.Close();
  }
  model.changed.Connect(closeIfGone);
  let lastGate;
  let lastRoute;
  const gating = ctx.CreateSignal();
  function regate() {
    const session = routed();
    const route = session?.id;
    if (route !== lastRoute) {
      lastRoute = route;
      model.hide();
      headerDrawn = false;
      closeIfGone();
    }
    const gate = session === void 0 ? "" : `${route}:${providerOf(session.id) ?? ""}:${session.directory}`;
    if (gate === lastGate) return;
    lastGate = gate;
    gating.Fire();
    closeIfGone();
  }
  Sessions.RoutedChanged.Connect(regate);
  Sessions.Changed.Connect(regate);
  Composer.PickerChanged.Connect(regate);
  ctx.AddSlot({
    id: "usage",
    at: "session.header",
    // After the app's own context indicator (order 10).
    order: 20,
    render: (view, props) => {
      const sessionId = props.sessionId;
      if (sessionId === void 0 || !headerOnScreen(sessionId, props.active)) {
        headerDrawn = false;
        model.hide("legacy-header");
        task.defer(closeIfGone);
        return null;
      }
      const at = askFor(sessionId, props.directory);
      model.show("legacy-header", `${sessionId}:${at.directory ?? ""}`, at);
      const snapshot = model.snapshot();
      if (!hasToShow(snapshot)) {
        headerDrawn = false;
        task.defer(closeIfGone);
        return null;
      }
      headerDrawn = true;
      const key = `zai-usage-${sessionId}`;
      const version = `${props.compact === true}:${model.changed.Version()}:${model.clock.Version()}:${I18n.Locale().id}`;
      return view.Memo(
        `${key}:item`,
        version,
        () => buildHeaderItem(ui2, snapshot, names, System.Now(), {
          key,
          compact: props.compact === true,
          open: () => Popover.Toggle({
            id: POPOVER_ID,
            anchorKey: key,
            triggerKey: key,
            side: "bottom",
            align: "end",
            data: { directory: at.directory, server: at.server }
          })
        })
      );
    }
  });
  ctx.AddPopover({
    id: POPOVER_ID,
    title: "Z.AI Coding Plan",
    width: 300,
    render: (view, popoverProps) => {
      const data = popoverProps.data;
      const at = data === void 0 ? void 0 : { directory: data.directory, server: data.server };
      const version = `${model.changed.Version()}:${model.clock.Version()}:${at?.directory ?? ""}:${at?.server ?? ""}:${I18n.Locale().id}`;
      return view.Memo(
        "zai-usage-popover",
        version,
        () => buildDetails(ui2, model, names, System.Now(), { at, close: () => Popover.Close() })
      );
    }
  });
  ctx.AddComposerPill({
    id: "usage",
    show: (props) => {
      if (!pillOnScreen(props.sessionId)) {
        model.hide("legacy-pill");
        return void 0;
      }
      const at = askFor(props.sessionId, props.directory);
      model.show("legacy-pill", `${props.sessionId}:${at.directory ?? ""}`, at);
      return buildPillView(model.snapshot(), names, System.Now());
    },
    // The host owns the capsule and the menu's frame; everything inside is the details.
    renderMenu: (view, props) => {
      const at = askFor(props.sessionId, props.directory);
      const version = `${model.changed.Version()}:${model.clock.Version()}:${at.directory ?? ""}:${at.server ?? ""}:${I18n.Locale().id}`;
      return view.Memo("zai-usage-pill-menu", version, () => buildDetails(ui2, model, names, System.Now(), { at }));
    }
  });
  let hubDrawn = false;
  function hubOnScreen(sessionId, active) {
    return sessionId !== void 0 && active === true && !Layout.Narrow();
  }
  function closeHubIfGone() {
    if (!Popover.IsOpen(HUB_POPOVER_ID)) return;
    const session = routed();
    const hangs = session !== void 0 && hubDrawn && !Layout.Narrow() && hasHubToShow(model.hub());
    if (!hangs) Popover.Close();
  }
  model.changed.Connect(closeHubIfGone);
  Sessions.RoutedChanged.Connect(closeHubIfGone);
  ctx.AddSlot({
    id: "model-hub",
    at: "session.header",
    // Beside the existing Z.AI usage item (order 20).
    order: 21,
    render: (view, props) => {
      const sessionId = props.sessionId;
      if (sessionId === void 0 || !hubOnScreen(sessionId, props.active)) {
        hubDrawn = false;
        model.hide("hub-header");
        task.defer(closeHubIfGone);
        return null;
      }
      const at = askFor(sessionId, props.directory);
      model.show("hub-header", `${sessionId}:${at.directory ?? ""}`, at);
      const hub = model.hub();
      if (!hasHubToShow(hub)) {
        hubDrawn = false;
        model.hide("hub-header");
        task.defer(closeHubIfGone);
        return null;
      }
      hubDrawn = true;
      const key = `model-hub-${sessionId}`;
      const version = `${props.compact === true}:${model.changed.Version()}:${model.clock.Version()}:${I18n.Locale().id}`;
      return view.Memo(
        `${key}:item`,
        version,
        () => buildHubHeaderItem(ui2, hub, System.Now(), {
          key,
          compact: props.compact === true,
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
      return buildHubPillView(model.hub(), System.Now());
    },
    renderMenu: (view, props) => {
      const at = askFor(props.sessionId, props.directory);
      const version = `${model.changed.Version()}:${model.clock.Version()}:${at.directory ?? ""}:${at.server ?? ""}:${I18n.Locale().id}`;
      return view.Memo("model-hub-pill-menu", version, () => buildHubDetails(ui2, model, System.Now(), { at, narrow: true }));
    }
  });
  ctx.AddCommand({
    id: "refresh",
    title: "Z.AI usage: refresh now",
    group: "Z.AI",
    slash: { name: "zai-usage" },
    run: async () => {
      await model.refresh(true);
      const latest = model.snapshot();
      Toast.Show({
        title: "Z.AI Coding Plan",
        description: latest === null ? "no data" : summarize(latest, names, System.Now()),
        variant: latest?.ok === true ? "success" : "error"
      });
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
var POPOVER_ID, HUB_POPOVER_ID;
var init_setup = __esm({
  "gui/src/setup.ts"() {
    "use strict";
    init_usage();
    init_hubFormat();
    init_format();
    init_hubViews();
    init_model();
    init_views();
    POPOVER_ID = "zai-usage";
    HUB_POPOVER_ID = "model-hub";
  }
});

// gui/src/init.ts
var plugin = require("@opencode/plugin");
var ui = require("@opencode/ui");
var { setup: setup2 } = (init_setup(), __toCommonJS(setup_exports));
module.exports = plugin.defineWindow((ctx) => setup2(ctx, ui));
