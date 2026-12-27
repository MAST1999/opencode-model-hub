#!/usr/bin/env bun
import { spawnSync } from "node:child_process"
import {
  claudeUsageStatePath,
  extractClaudeQuota,
  formatClaudeStatusLine,
  writeClaudeUsageState,
  type ClaudeUsageState,
} from "./claude.js"

/**
 * Opt-in Claude Code statusLine bridge.
 *
 * Configure it yourself in Claude Code settings (never edited automatically):
 *   "statusLine": { "type": "command", "command": "bun /path/to/claude-statusline.ts" }
 *
 * To keep an existing status line while capturing quota, wrap it explicitly:
 *   "statusLine": {
 *     "type": "command",
 *     "command": "bun /path/to/claude-statusline.ts --forward '~/.claude/statusline.sh'"
 *   }
 * or set ZAI_USAGE_CLAUDE_STATUSLINE_FORWARD in the command's environment.
 *
 * Reads the statusLine JSON from stdin, writes ONLY rate_limits.five_hour and
 * rate_limits.seven_day (used_percentage, resets_at) plus capture time to an
 * owner-only state file, then prints either the wrapped command's output or a
 * compact quota line. It never prints stdin, logs, reads credentials, or
 * modifies any settings file.
 */

export const CLAUDE_STATUSLINE_STATE_ENV = "ZAI_USAGE_CLAUDE_STATUSLINE_STATE"
export const CLAUDE_STATUSLINE_FORWARD_ENV = "ZAI_USAGE_CLAUDE_STATUSLINE_FORWARD"
const MAX_PARSE_BYTES = 1_000_000

export type StatusLineBridgeArgs = {
  forward?: string
  statePath: string
  help?: boolean
}

export function parseStatusLineBridgeArgs(argv: string[], env: Record<string, string | undefined> = process.env): StatusLineBridgeArgs {
  let forward = env[CLAUDE_STATUSLINE_FORWARD_ENV]?.trim() || undefined
  let statePath = env[CLAUDE_STATUSLINE_STATE_ENV]?.trim() || claudeUsageStatePath()
  let help = false
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === "--help" || arg === "-h") {
      help = true
    } else if (arg === "--forward") {
      const next = argv[index + 1]
      if (typeof next === "string") {
        forward = next
        index++
      }
    } else if (arg.startsWith("--forward=")) {
      forward = arg.slice("--forward=".length)
    } else if (arg === "--state") {
      const next = argv[index + 1]
      if (typeof next === "string") {
        statePath = next
        index++
      }
    } else if (arg.startsWith("--state=")) {
      statePath = arg.slice("--state=".length)
    }
  }
  return { forward: forward?.trim() || undefined, statePath, help }
}

export function statusLineBridgeHelp(): string {
  return [
    "Usage: claude-statusline.ts [--forward <command>] [--state <path>]",
    "Reads Claude Code statusLine JSON on stdin; stores only rate_limits quota windows;",
    "prints a compact Claude quota line or the --forward command's output.",
  ].join("\n")
}

export type RunStatusLineBridgeOptions = {
  forward?: string
  statePath?: string
  now?: number
  timeoutMs?: number
}

/** Pure-ish bridge body used by main and tests. Never logs or echoes stdin. */
export async function runStatusLineBridge(rawInput: string, options: RunStatusLineBridgeOptions = {}): Promise<string> {
  let state: ClaudeUsageState | undefined
  try {
    if (rawInput.length > 0 && Buffer.byteLength(rawInput, "utf8") <= MAX_PARSE_BYTES) {
      const parsed: unknown = JSON.parse(rawInput)
      state = extractClaudeQuota(parsed, options.now ?? Date.now())
      if (state) await writeClaudeUsageState(state, options.statePath ?? claudeUsageStatePath()).catch(() => {})
    }
  } catch {
    // Malformed or missing statusLine input: keep forwarding/working silently.
  }

  const forward = options.forward?.trim()
  if (forward) {
    try {
      const result = spawnSync(forward, {
        shell: true,
        input: rawInput,
        encoding: "utf8",
        timeout: options.timeoutMs ?? 15_000,
        maxBuffer: 2 * 1024 * 1024,
      })
      const output = typeof result.stdout === "string" ? result.stdout : ""
      if (result.error === undefined && result.status === 0) return output
      if (output) return output
    } catch {
      // Fall through to the compact quota line.
    }
  }
  return formatClaudeStatusLine(state)
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString("utf8")
}

async function main(): Promise<void> {
  const args = parseStatusLineBridgeArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write(`${statusLineBridgeHelp()}\n`)
    return
  }
  const rawInput = await readStdinText().catch(() => "")
  const output = await runStatusLineBridge(rawInput, { forward: args.forward, statePath: args.statePath }).catch(() => "")
  if (output) process.stdout.write(output.endsWith("\n") ? output : `${output}\n`)
}

if (import.meta.main) {
  await main().catch(() => {
    // A status line must never fail Claude Code or print sensitive details.
  })
}
