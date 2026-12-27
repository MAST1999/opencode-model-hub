import { expect, test } from "bun:test"
import tui from "../tui.js"

test("only /model-hub refreshes usage and shows a summary toast; legacy /zai-usage command stays removed", async () => {
  const calls: unknown[] = []
  const toasts: unknown[] = []
  const slots: string[] = []
  let commands: any[] = []
  const noop = () => {}
  const cleanup = await tui.setup({
    options: {},
    client: { rpc: () => ({
      events: { on: () => noop },
      getHub: async (input: unknown) => {
        calls.push(input)
        return { ok: false, subscriptions: [], fetchedAt: 0 }
      },
      getUsage: async () => ({ ok: false, level: "", windows: [], error: "unused", fetchedAt: 0 }),
    }) },
    storage: { memory: (_key: string, { initial }: any) => [initial, (update: any) => update(initial)] },
    ui: { slot: (entry: any) => { slots.push(entry.append); return noop }, toast: { show: (toast: unknown) => toasts.push(toast) } },
    keymap: { layer: (layer: any) => { commands = layer().commands } },
  } as any)
  try {
    // Exactly one slash/palette command remains: the Model Hub refresh + summary toast.
    expect(commands).toHaveLength(1)
    expect(commands[0]).toMatchObject({
      id: "model-hub.dashboard", slash: { name: "model-hub" }, palette: true, bind: "ctrl+alt+u",
    })
    expect(commands[0].slash.aliases).toBeUndefined()
    expect(commands.some((command) => command.id === "zai-usage" || command.slash?.name === "zai-usage")).toBe(false)
    expect(commands.some((command) => command.slash?.aliases?.includes("zai-usage"))).toBe(false)
    // One consolidated Model Hub widget (legacy Z.AI sidebar widget removed).
    expect(slots).toEqual(["sidebar.footer"])
    await commands[0].run()
    // /model-hub forces a usage refresh and reports a summary toast, not a dashboard dialog.
    expect(calls).toEqual([{ force: true }])
    expect(toasts).toEqual([{ title: "Model Hub", message: "Quota unavailable", variant: "warning" }])
  } finally {
    if (typeof cleanup === "function") cleanup()
  }
})
