# Installation

## From npm (released builds)

Official releases publish
[`@aguil/agents`](https://www.npmjs.com/package/@aguil/agents). The published
bin is a Node shim (Node **`>= 20`**) that runs the Bun-targeted bundle with Bun
**`>= 1.3.13`**. Fresh `npm install -g` installs the pinned `bun` dependency, so
Bun does not need to be on `PATH` beforehand.

```bash
npm install -g @aguil/agents
agents code-review --help
```

Published packages also ship the config-declared code-review harness. A bare
workspace with no `.agents/` tree can run reviews directly:

```bash
agents code-review --workspace /path/to/repo
```

To install a user-global copy for customization or audit across repositories:

```bash
agents harness install code-review
agents code-review --workspace /path/to/repo
```

Config harness resolution is workspace `.agents` first, then `~/.agents`, then
the packaged fallback. Use `--agents-dir <path>` or
`AGENTS_CODE_REVIEW_AGENTS_DIR` for an explicit one-off override.

## From pnpm (links skills)

pnpm can install the CLI and link the bundled skills in one step:

```bash
pnpm add -g @aguil/agents   # pnpm 12.24 or later links skills globally
pnpm approve -g             # approve skills, and bun's build script if wanted
```

pnpm links skills only into agent skill directories that already exist (such as
`~/.agents/skills` or `~/.claude/skills`), or into the one belonging to the
agent that runs pnpm. Delete hand-installed copies of these skills first: when a
directory with the same name exists, pnpm links ours under a prefixed name such
as `pnpm-@aguil+agents-code-review`, and links between playbooks then miss it or
reach the old copy. `agents skills install` refuses to write into a pnpm-linked
skill.

With npm, mise, or a local build, install skills with `agents skills install`
(see [utilities.md](utilities.md#agents-skills)).

## Local build (development / day-to-day)

Install pinned tooling and build the CLI:

```bash
mise trust
mise install
bun install
bun run build
```

`mise.toml` pins bun, pre-commit, and prettier; hooks and `format:md*` scripts
use `mise exec --locked`. See
[`.agents/rules/pre-commit-checks.md`](../../.agents/rules/pre-commit-checks.md)
for the full pre-commit gate list.

`bun run build` runs three steps:

1. `prebuild` — embeds role prompts into
   `harnesses/code-review/src/embedded-prompts.ts`
2. `build` — bundles the CLI to `dist/index.js` with `--target=bun`
3. `postbuild` — creates the executable Node→Bun launcher at `dist/agents`

```bash
./dist/agents --help
./dist/agents code-review --adapter fake
```

`dist/` is gitignored and must be built per checkout/host. Dev runs
(`bun run agents ...`) still work without a build and continue using prompt
files from `harnesses/code-review/prompts/`.

## Running from another repo checkout

After building once in the `aguil/agents` checkout, invoke the launcher from any
other working directory:

```bash
/path/to/aguil/agents/dist/agents code-review \
  --workspace /path/to/work/repo \
  --adapter opencode \
  --model opencode/gpt-5.3-codex
```

## Verification

```bash
which opencode && opencode --version   # OpenCode adapter
which claude  && claude --version      # Claude adapter
which agent   && agent --version       # Cursor adapter
```

---

For maintainer release steps (npm tarball, OIDC trusted publishing, annotated
tags), see [`BUILD.md`](../../BUILD.md).
