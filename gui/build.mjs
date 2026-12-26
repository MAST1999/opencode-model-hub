// Builds the Desktop part's window half: gui/src/init.ts -> gui/init.js, one CommonJS file.
//
// Why esbuild, and not Vite or tsdown: both bundle through rolldown, whose runtime helper calls
// `Object.setPrototypeOf`, and the app's JavaScript VM has no such function. A half built that way
// fails to load ("TypeError: Object.setPrototypeOf is not a function", measured on OpenCode
// Desktop 2.6.1 on 2026-12-18). esbuild's CommonJS output needs only `Object.defineProperty` and
// its kin, which the VM has (DECISIONS.md, D20).
//
//   bun run build:gui            write gui/init.js
//   bun gui/build.mjs --check    build in memory, and fail when gui/init.js on disk differs
import { build } from "esbuild"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const here = (relative) => fileURLToPath(new URL(relative, import.meta.url))
const outfile = here("./init.js")

/** Everything both modes share. Paths are absolute and anchored at the package root, so the output is the same from any directory. */
const options = {
  absWorkingDir: here("../"),
  entryPoints: [here("./src/init.ts")],
  bundle: true,
  // The app's window loads CommonJS, and nothing from node_modules but the modules it provides itself.
  format: "cjs",
  // Not Node's: no `__dirname` or `require` shims.
  platform: "neutral",
  target: "es2021",
  external: ["@opencode/*", "@rune/*"],
  // The entry is CommonJS in a `"type": "module"` package on purpose: the app hands the entry its
  // own `require`, `module` and `exports`, so esbuild's advice for Node does not apply here.
  logOverride: { "commonjs-variable-in-esm": "silent" },
  logLevel: "warning",
  outfile,
}

function fail(message) {
  console.error(message)
  process.exit(1)
}

if (process.argv.includes("--check")) {
  const result = await build({ ...options, write: false })
  const fresh = Buffer.from(result.outputFiles[0].contents)
  let onDisk
  try {
    onDisk = readFileSync(outfile)
  } catch {
    fail("gui/init.js is missing: run `bun run build:gui` and commit the file")
  }
  if (!onDisk.equals(fresh)) {
    fail("gui/init.js is not what gui/src builds now: run `bun run build:gui` and commit the result")
  }
  console.log(`gui/init.js is what gui/src builds (${onDisk.length} bytes)`)
} else {
  await build(options)
  console.log(`built ${outfile}`)
}