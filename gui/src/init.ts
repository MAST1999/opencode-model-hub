/**
 * zai-usage — Desktop part entry (OpenCode Desktop 2.6 and later).
 *
 * The app loads this file as the plugin's window half and runs its `setup` once
 * per window (DECISIONS.md, D20). `bun run build:gui` builds it from `src/`: the
 * window runs in the app's JavaScript VM, which loads CommonJS, provides
 * `@opencode/*` itself and compiles no TypeScript. Edit `src/`, not this file.
 */
const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const { setup }: { setup: (ctx: WindowContext, ui: UiLibrary) => void } = require("./setup.js")

module.exports = plugin.defineWindow((ctx) => setup(ctx, ui))