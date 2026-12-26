// Smoke test for the packed Desktop part: the manifest against its schema, package.json's wiring
// (the export, `files`, the versions), and that the built entry loads the way OpenCode Desktop's
// window loads it and asks for no module the app does not provide. gui/check.mjs does the work;
// this runs it on an unpacked tarball.
//
//   bun .github/scripts/smoke-gui.mjs <directory holding the unpacked package>
import { check } from "../../gui/check.mjs"

if (!process.argv[2]) {
  console.error("usage: bun smoke-gui.mjs <package directory>")
  process.exit(2)
}
check(process.argv[2])