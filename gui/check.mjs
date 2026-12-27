// Checks the Desktop part's packaging before a commit or a release:
//   - gui/plugin.toml against the manifest schema @opencode/plugin publishes (the keywords the
//     manifest uses: required keys, no other keys, patterns, string and list types, item enums,
//     unique items, and what a store entry must and may set);
//   - package.json: the export points at the manifest, `files` ships everything the app reads,
//     and the manifest's version is the package's;
//   - the built entry loads the way the app loads it, and asks for no module the app does not provide.
//
//   bun gui/check.mjs [directory]      the directory defaults to this checkout
//
// The release workflow runs it on the unpacked tarball through .github/scripts/smoke-gui.mjs.
// It needs Bun for `Bun.TOML.parse`.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

const fail = []

/** The module names the app's window provides (`require` overloads of the plugin contract). */
const PROVIDED = ["@opencode/plugin", "@opencode/ui", "@rune/ui", "@rune/signal"]
/** The plugin's id, fixed (DECISIONS.md, D14). */
const PLUGIN_ID = "zai-usage"

function walk(directory) {
  const out = []
  for (const name of readdirSync(directory)) {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) out.push(...walk(path))
    else out.push(path)
  }
  return out
}

/** True when `path` (relative to the package root, POSIX separators) is shipped by `files`: listed itself, or under a listed directory. */
function shipped(root, files, path) {
  return files.some((entry) => {
    if (entry === path || entry.replace(/\/$/, "") === path) return true
    const listed = join(root, entry)
    return existsSync(listed) && statSync(listed).isDirectory() && path.startsWith(`${entry.replace(/\/$/, "")}/`)
  })
}

/** A stand-in for a provided module: every read is a no-op that is never a thenable. */
function standIn(name) {
  const placeholder = new Proxy(function inert() {}, {
    get: (_target, key) =>
      key === "then" ? undefined : key === Symbol.toPrimitive || key === "toString" ? () => `[inert module ${name}]` : placeholder,
    apply: () => undefined,
    construct: () => ({}),
  })
  return placeholder
}

export function check(directory = fileURLToPath(new URL("../", import.meta.url))) {
  const root = resolve(directory)
  const rel = (path) => relative(root, path).split(sep).join("/")
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))

  // ---- where the window half is ---------------------------------------------------------------
  const target = pkg.exports?.["./gui-experimental"]
  if (typeof target !== "string" || !target.endsWith("/plugin.toml") && target !== "./plugin.toml") {
    fail.push(`exports["./gui-experimental"] must point at a file named plugin.toml; it is ${JSON.stringify(target)}`)
  }
  const manifestPath = join(root, target ?? "./plugin.toml")
  const folder = dirname(manifestPath)
  if (!existsSync(manifestPath)) fail.push(`the manifest is missing: ${rel(manifestPath)}`)
  let manifest = {}
  if (existsSync(manifestPath)) {
    try {
      manifest = Bun.TOML.parse(readFileSync(manifestPath, "utf8"))
    } catch (error) {
      fail.push(`plugin.toml does not parse: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // ---- the manifest against the published schema ----------------------------------------------
  // The schema as the installed @opencode/plugin publishes it; else the copy beside the manifest
  // (a checkout without node_modules); else the copy beside this script, which is where the
  // release workflow's smoke test finds it: it runs this file from the checkout against an
  // unpacked tarball, and the tarball ships no schema.
  const published = fileURLToPath(new URL("../node_modules/@opencode/plugin/gui-experimental/plugin.schema.json", import.meta.url))
  const schemaPath = [published, join(folder, "plugin.schema.json"), fileURLToPath(new URL("./plugin.schema.json", import.meta.url))].find((path) => existsSync(path))
  if (schemaPath === undefined) {
    fail.push("no manifest schema found: not in node_modules/@opencode/plugin/gui-experimental, nor beside the manifest, nor beside this script")
  }
  const schema = existsSync(schemaPath) ? JSON.parse(readFileSync(schemaPath, "utf8")) : { required: [], properties: {} }
  for (const key of schema.required) if (!(key in manifest)) fail.push(`plugin.toml is missing ${key}`)
  for (const key of Object.keys(manifest)) {
    if (!(key in schema.properties)) fail.push(`plugin.toml sets ${key}, which the manifest schema does not know`)
  }
  for (const [key, property] of Object.entries(schema.properties)) {
    const value = manifest[key]
    if (value === undefined) continue
    if (property.pattern && !new RegExp(property.pattern).test(String(value))) fail.push(`plugin.toml: ${key} = ${JSON.stringify(value)} does not match ${property.pattern}`)
    if (property.type === "array" && !Array.isArray(value)) {
      fail.push(`plugin.toml: ${key} must be a list; it is ${JSON.stringify(value)}`)
      continue
    }
    if (property.type === "string" && typeof value !== "string") {
      fail.push(`plugin.toml: ${key} must be a string; it is ${JSON.stringify(value)}`)
      continue
    }
    if (property.type === "array" && property.uniqueItems && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) {
      fail.push(`plugin.toml: ${key} repeats an item`)
    }
    if (property.type === "array" && property.items?.enum) {
      for (const item of value) if (!property.items.enum.includes(item)) fail.push(`plugin.toml: ${key} lists ${JSON.stringify(item)}, not one of ${property.items.enum.join(", ")}`)
    }
    if (property.type === "array" && property.items?.required) {
      for (const [index, item] of value.entries()) {
        if (typeof item !== "object" || item === null) {
          fail.push(`plugin.toml: entry ${index} of ${key} is not a table`)
          continue
        }
        for (const needed of property.items.required) if (!(needed in item)) fail.push(`plugin.toml: entry ${index} of ${key} is missing ${needed}`)
        for (const name of Object.keys(item)) if (!(name in (property.items.properties ?? {}))) fail.push(`plugin.toml: entry ${index} of ${key} sets ${name}, which the schema does not know`)
        if (property.items.properties?.scope !== undefined && item.scope !== undefined && !property.items.properties.scope.enum.includes(item.scope)) {
          fail.push(`plugin.toml: entry ${index} of ${key} has scope ${JSON.stringify(item.scope)}, not one of ${property.items.properties.scope.enum.join(", ")}`)
        }
      }
    }
  }
  if (manifest.id !== PLUGIN_ID) fail.push(`plugin.toml id must stay "${PLUGIN_ID}" (it is ${JSON.stringify(manifest.id)})`)
  if (manifest.version !== pkg.version) fail.push(`plugin.toml version (${manifest.version}) must equal package.json version (${pkg.version})`)

  // ---- the entry and the shipped files --------------------------------------------------------
  const entry = manifest.entry ?? schema.properties.entry?.default ?? "init.js"
  const entryPath = join(folder, entry)
  if (!existsSync(entryPath)) fail.push(`the window half's entry is missing: ${rel(entryPath)}`)
  const files = Array.isArray(pkg.files) ? pkg.files : []
  for (const path of files) if (!existsSync(join(root, path))) fail.push(`package.json files lists ${path}, which does not exist`)
  for (const key of Object.keys(pkg.exports ?? {})) {
    const exported = pkg.exports[key]
    if (typeof exported !== "string") {
      fail.push(`exports[${JSON.stringify(key)}] must be a plain file path; this check reads nothing else`)
      continue
    }
    if (!shipped(root, files, exported.replace(/^\.\//, ""))) fail.push(`exports[${JSON.stringify(key)}] -> ${exported} is not covered by files`)
  }
  // The app reads plugin.toml, *.js, locales/*.json and icons/*.svg from the manifest's folder.
  if (existsSync(folder)) {
    for (const path of walk(folder)) {
      const posix = rel(path)
      if (posix.startsWith(`${rel(folder)}/src/`) || /\.(ts|tsx|mts|mjs)$/.test(posix) || /\/(tsconfig|plugin\.schema)\.json$/.test(posix)) continue
      if (!shipped(root, files, posix)) fail.push(`${posix} is in the window half's folder but not in files`)
    }
  }

  // ---- the built entry, loaded the way the app loads it ---------------------------------------
  if (existsSync(entryPath)) {
    const code = readFileSync(entryPath, "utf8")
    for (const [token, why] of [
      ["Object.setPrototypeOf", "the app's JavaScript VM has no such function (it is what rolldown's output calls)"],
      ["Object.preventExtensions", "the app's JavaScript VM has no such function"],
      ["Intl.", "the app's JavaScript VM has no Intl"],
      ["globalThis", "the app's JavaScript VM has no globalThis (use explicit bindings/parameters)"],
    ]) {
      if (code.includes(token)) fail.push(`gui/${entry} uses ${token}: ${why}`)
    }
    if (/^\s*(import|export)[\s{(]/m.test(code) || /\bimport\s*\(/.test(code)) fail.push(`gui/${entry} has an ES module statement: the app's window loads CommonJS`)
    const loaded = { exports: {} }
    const asked = new Set()
    const halves = {}
    const DEFINES = {
      "@opencode/plugin": {
        defineWindow: (setup) => {
          halves.window = setup
          return { __opencodeBrand: "PluginHalf" }
        },
        defineApp: (setup) => {
          halves.app = setup
          return { __opencodeBrand: "PluginHalf" }
        },
      },
    }
    new Function("require", "module", "exports", code)((name) => {
      if (!PROVIDED.includes(name)) throw new Error(`the entry requires a module the app does not provide: ${name}`)
      asked.add(name)
      return name in DEFINES ? { ...standIn(name), ...DEFINES[name] } : standIn(name)
    }, loaded, loaded.exports)
    const exported = loaded.exports
    if (exported?.__opencodeBrand !== "PluginHalf") throw new Error("the entry does not export what plugin.defineWindow or plugin.defineApp returned")
    if (typeof halves.window !== "function") throw new Error("the entry does not define a window half")
    if (halves.app !== undefined && manifest.app === undefined) throw new Error("the entry defines an app half, but plugin.toml names no app entry")

    if (fail.length === 0) {
      console.log(
        `Desktop part: plugin.toml is valid (${manifest.id} ${manifest.version}, contract ${manifest.contract}${manifest.capabilities ? `, ${manifest.capabilities.join(", ")}` : ", no capabilities"}); ` +
          `${entry} loads and requires only ${[...asked].join(", ")}`,
      )
    }
  }

  if (fail.length > 0) {
    console.error(fail.map((line) => `- ${line}`).join("\n"))
    process.exit(1)
  }
  return true
}

if (import.meta.main) {
  check(process.argv[2])
}