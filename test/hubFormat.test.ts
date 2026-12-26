import { describe, expect, test } from "bun:test"
import { decorateSubscription, unavailableSubscription } from "../hub.js"
import { hubCards, hubHeaderText, hubPillText, unavailableLines, type DisplayCard } from "../hubFormat.js"
import type { UsageWindow } from "../rpc.js"

const NOW = Date.UTC(2026, 11, 26, 12, 0, 0)
const w = (o: Partial<UsageWindow> = {}): UsageWindow => ({
  id: "5h", label: "5h", kind: "coding", usedPercent: 49, remainingPercent: 51,
  resetAt: NOW + 3_600_000, used: null, quota: null, remaining: null, ...o,
})

function sub(id: string, name: string, windows: UsageWindow[], fetchedAt = NOW) {
  return decorateSubscription({ id, name, status: "ok", level: "", windows, fetchedAt, source: "x", stale: false, integration: "x" }, [], NOW)
}

describe("hubFormat shared view data for 3 providers and single windows", () => {
  test("ZAI, Go and GPT produce three cards with honest rings and names", () => {
    const snapshot = {
      ok: true,
      subscriptions: [
        sub("zai", "Z.AI Coding Plan", [w({ usedPercent: 7, remainingPercent: 93 }), w({ id: "weekly", label: "Weekly", usedPercent: 93, remainingPercent: 7, resetAt: NOW + 3 * 86_400_000 })]),
        sub("go", "OpenCode Go", [w({ id: "rolling", usedPercent: 3, remainingPercent: 97 }), w({ id: "weekly", label: "Weekly", usedPercent: 18, remainingPercent: 82, resetAt: NOW + 3 * 86_400_000 }), w({ id: "monthly", label: "Monthly", kind: "other", usedPercent: 0, remainingPercent: 100, resetAt: NOW + 12 * 86_400_000 })]),
        sub("gpt", "ChatGPT / Codex", [w({ usedPercent: 49, remainingPercent: 51 }), w({ id: "weekly", label: "Weekly", usedPercent: 23, remainingPercent: 77, resetAt: NOW + 7 * 86_400_000 })]),
      ],
      fetchedAt: NOW,
    }
    const cards: DisplayCard[] = hubCards(snapshot, NOW)
    expect(cards.map((c) => c.name)).toEqual(["Z.AI Coding Plan", "OpenCode Go", "ChatGPT / Codex"])
    expect(cards[2].weeklyRemaining).toBe(77)
    expect(cards[2].shortRemaining).toBe(51)
    expect(cards[2].partial).toBe(false)
    expect(hubPillText(snapshot, NOW)).toBe("Z.AI 7% · Go 82% · GPT 51%")
    expect(unavailableLines(snapshot)).toEqual([])
    expect(hubHeaderText(snapshot, NOW)).toContain("just now")
  })

  test("single-window GPT source is shown honestly with a dot for missing window, never a fake 0% ring", () => {
    const snapshot = {
      ok: true,
      subscriptions: [sub("gpt", "ChatGPT / Codex", [w({ usedPercent: 49, remainingPercent: 51 })])],
      fetchedAt: NOW,
    }
    const [card] = hubCards(snapshot, NOW)
    expect(card.weeklyPresent).toBe(false)
    expect(card.shortPresent).toBe(true)
    expect(card.partial).toBe(true)
    expect(card.rings.startsWith("·")).toBe(true)
    expect(card.hover).toContain("Partial quota")
    expect(hubPillText(snapshot, NOW)).toBe("GPT 51%")
  })

  test("unavailable GPT with fetchedAt 0 has no fabricated age", () => {
    const snapshot = {
      ok: true,
      subscriptions: [unavailableSubscription("gpt", "ChatGPT / Codex", "GPT quota unavailable", "x", 0)],
      fetchedAt: 0,
    }
    expect(hubCards(snapshot, NOW)).toEqual([])
    expect(unavailableLines(snapshot).map((l) => l.text)).toEqual(["GPT quota unavailable"])
    expect(hubHeaderText(snapshot, NOW)).toBe("Model Hub · No quota reading")
  })
})