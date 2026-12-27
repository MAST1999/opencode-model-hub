import type { UsageWindow } from "./rpc.js"
import { clampPercent, finiteNumber, isRecord } from "./hub.js"

/**
 * Independent ChatGPT / Codex quota reader via the official local
 * `codex app-server` stdio JSONL protocol:
 *   initialize → initialized → account/rateLimits/read
 *
 * Only sanitized quota fields leave this module: limitId, ordinaryUsageAllowed
 * and per-window usedPercent / windowDurationMins / resetsAt. Account IDs,
 * plan metadata, credits, paths and raw payloads are never returned or logged;
 * no credential files are read and no shell is used.
 */

export type SanitizedWindow = {
  id: string
  label: string
  kind: UsageWindow["kind"]
  usedPercent: number
  windowDurationMins: number | null
  resetsAtSeconds: number | null
}

export type GptQuotaResult = {
  ok: boolean
  limitId: string | null
  ordinaryUsageAllowed: boolean | null
  windows: SanitizedWindow[]
  error?: string
  source: string
}

export type SpawnLike = {
  stdin: { write(data: string | Uint8Array): unknown }
  stdout: AsyncIterable<Uint8Array | string>
  kill(): void
  exited: Promise<number | null>
}

export type SpawnFn = (argv: readonly string[]) => SpawnLike

const CODEX_BIN = "/usr/bin/codex"
const SOURCE = "Official local codex app-server (account/rateLimits/read)"

/** Convert a duration in minutes to a stable window id and label. */
export function windowIdentity(durationMins: number | null): { id: string; label: string } {
  if (durationMins === null) return { id: "codex-window", label: "Codex" }
  if (durationMins === 300) return { id: "5h", label: "5h" }
  if (durationMins === 10080) return { id: "weekly", label: "Weekly" }
  if (durationMins % 1440 === 0) return { id: `${durationMins / 1440}d`, label: `${durationMins / 1440}d` }
  if (durationMins % 60 === 0) return { id: `${durationMins / 60}h`, label: `${durationMins / 60}h` }
  return { id: `${durationMins}m`, label: `${durationMins}m` }
}

function sanitizeSnapshot(snapshot: unknown): SanitizedWindow[] {
  if (!isRecord(snapshot)) return []
  const out: SanitizedWindow[] = []
  for (const [key, raw] of [
    ["primary", snapshot.primary],
    ["secondary", snapshot.secondary],
  ] as const) {
    if (!isRecord(raw)) continue
    const used = finiteNumber(raw.usedPercent)
    if (used === null) continue
    const mins = finiteNumber(raw.windowDurationMins)
    const durationMins = mins !== null && Number.isInteger(mins) && mins > 0 ? mins : null
    const reset = finiteNumber(raw.resetsAt)
    const resetsAtSeconds = reset !== null && Number.isInteger(reset) && reset > 1_000_000_000 ? reset : null
    const { id, label } = windowIdentity(durationMins)
    out.push({
      id: key === "primary" ? id : id === "codex-window" ? "secondary" : id,
      label,
      kind: "coding",
      usedPercent: clampPercent(used),
      windowDurationMins: durationMins,
      resetsAtSeconds,
    })
  }
  // Deduplicate by id; primary wins.
  return out.filter((window, index) => out.findIndex((other) => other.id === window.id) === index)
}

/** Sanitize an `account/rateLimits/read` result to quota fields only. */
export function sanitizeRateLimits(result: unknown): GptQuotaResult {
  if (!isRecord(result)) return { ok: false, limitId: null, ordinaryUsageAllowed: null, windows: [], error: "invalid rateLimits result", source: SOURCE }
  const hasOrdinary = Object.prototype.hasOwnProperty.call(result, "ordinaryUsageAllowed")
  const ordinary = typeof result.ordinaryUsageAllowed === "boolean" ? result.ordinaryUsageAllowed : null
  const byId = isRecord(result.rateLimitsByLimitId) ? result.rateLimitsByLimitId : undefined
  const chosen =
    (byId?.codex ?? (byId && Object.values(byId).find(isRecord)) ?? result.rateLimits) as unknown
  const limitId = isRecord(chosen) && typeof chosen.limitId === "string" ? chosen.limitId : null
  const windows = sanitizeSnapshot(chosen)
  // The official schema defines an explicit null permission as unavailable:
  // never infer ordinary-usage health from percentages or reset times.
  if (hasOrdinary && ordinary === null) {
    return { ok: false, limitId, ordinaryUsageAllowed: null, windows: [], error: "GPT quota temporarily unavailable (ordinary usage permission unavailable)", source: SOURCE }
  }
  if (windows.length === 0) {
    return { ok: false, limitId, ordinaryUsageAllowed: ordinary, windows: [], error: "GPT quota temporarily unavailable (no windows)", source: SOURCE }
  }
  // ordinaryUsageAllowed false is a valid blocked/limited quota state, not a
  // transport failure: keep the reported windows so callers show them limited
  // instead of labelling the subscription temporarily unavailable and backing off.
  return { ok: true, limitId, ordinaryUsageAllowed: ordinary, windows, source: SOURCE }
}

function defaultSpawn(): SpawnLike {
  // Fixed argv, no shell; stderr ignored so nothing sensitive is captured.
  return Bun.spawn([CODEX_BIN, "app-server"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" }) as unknown as SpawnLike
}

/**
 * One bounded stdio JSONL exchange with the official local codex app-server.
 * Callers own dedup, caching and backoff. Never logs raw payloads.
 */
export async function readGptQuota(options: {
  spawn?: SpawnFn
  timeoutMs?: number
  maxBytes?: number
} = {}): Promise<GptQuotaResult> {
  const spawn = options.spawn ?? defaultSpawn
  const timeoutMs = Math.max(500, Math.min(30_000, options.timeoutMs ?? 8_000))
  const maxBytes = Math.max(1024, Math.min(256 * 1024, options.maxBytes ?? 64 * 1024))
  let proc: SpawnLike
  try {
    proc = spawn([CODEX_BIN, "app-server"])
  } catch {
    return { ok: false, limitId: null, ordinaryUsageAllowed: null, windows: [], error: "GPT quota temporarily unavailable", source: SOURCE }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let settled = false
  const finish = (result: GptQuotaResult): GptQuotaResult => {
    settled = true
    if (timer !== undefined) clearTimeout(timer)
    try { proc.kill() } catch { /* already exited */ }
    void proc.exited.catch(() => {})
    return result
  }
  try {
    const enc = new TextEncoder()
    proc.stdin.write(enc.encode(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "opencode-model-hub", version: "0.1.0" } } }) + "\n"))
    proc.stdin.write(enc.encode(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }) + "\n"))
    // Background quota poll: skip the separate reset-credit detail lookup we never use.
    proc.stdin.write(enc.encode(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } }) + "\n"))

    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs)
    })
    const reader = (async (): Promise<GptQuotaResult> => {
      let buffer = ""
      let bytes = 0
      for await (const chunk of proc.stdout) {
        if (settled) break
        const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
        bytes += text.length
        if (bytes > maxBytes) break
        buffer += text
        let index: number
        while ((index = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, index).trim()
          buffer = buffer.slice(index + 1)
          if (!line) continue
          let msg: unknown
          try { msg = JSON.parse(line) } catch { continue }
          if (!isRecord(msg) || msg.id !== 2) continue
          if (isRecord(msg.error)) {
            return finish({ ok: false, limitId: null, ordinaryUsageAllowed: null, windows: [], error: "GPT quota temporarily unavailable", source: SOURCE })
          }
          if (msg.result !== undefined) return finish(sanitizeRateLimits(msg.result))
        }
      }
      return finish({ ok: false, limitId: null, ordinaryUsageAllowed: null, windows: [], error: "GPT quota temporarily unavailable", source: SOURCE })
    })()
    const outcome = await Promise.race([reader, timeout])
    if (outcome === "timeout") {
      return finish({ ok: false, limitId: null, ordinaryUsageAllowed: null, windows: [], error: "GPT quota temporarily unavailable (timed out)", source: SOURCE })
    }
    return outcome
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (!settled) {
      try { proc.kill() } catch { /* already exited */ }
    }
  }
}