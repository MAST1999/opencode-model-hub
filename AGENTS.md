# zai-usage — agent notes

OpenCode V2 plugin: Z.AI GLM Coding Plan usage widget + agent quota warnings.
npm package `opencode-zai-usage-guard`, plugin id `zai-usage`.

Read [DECISIONS.md](DECISIONS.md) before changing behavior, adding options,
touching the warning pipeline, or cutting a release — it holds the rationale
(D-numbers), verified behaviors, and the testing recipes. `bun test` (64 tests)
and `bun run typecheck` must pass before every commit.

Invariants — each links to its why in DECISIONS.md:

- Keep the `/** @jsxImportSource @opentui/solid */` pragma on line 1 of `tui.tsx` (D15).
- Keep `solid-js` on 1.x (D19).
- Keep the key-resolution order in `index.ts` intact, credential store included (D3).
- Keep plugin id `zai-usage` and npm name `opencode-zai-usage-guard` as they are (D14).
- Keep every `exports` target covered by `files` in package.json (D18).
- Releases are tag-driven; the tag must equal package.json `version` (D16).
