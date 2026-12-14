# The `.agents/` directory

`.agents/` holds the declarative configuration that `agents` loads: how each
harness is wired, the policies roles run under, and supporting rules, role
files, and knowledge notes. This page is the single reference for its layout.
The loader in
[`packages/harness-config/src/index.ts`](../../packages/harness-config/src/index.ts)
is the authority; where this page and the code disagree, the code wins.

## Layout

```text
.agents/
├── manifest.yaml                     # declares enabled harnesses (not enforced)
├── harnesses/
│   └── <harness-id>/
│       ├── harness.yaml              # harness spec (required)
│       ├── prompts/*.md              # optional, via role prompt_path
│       └── .agents-package-version   # written by `agents harness install`
├── policies/
│   └── <policy-id>.yaml              # capability and limit policy
├── agents/
│   └── <role-id>/
│       └── agent.md                  # repo-scoped role file
├── knowledge/                        # workspace .agents/ only, see below
│   └── **/*.md                       # notes for the knowledge providers
├── rules/
│   └── *.md                          # canonical wording for repo rules
├── schemas/
│   ├── manifest.schema.json
│   ├── harness.schema.json
│   └── policy.schema.json
└── skills/<skill-id>/                # user-global ~/.agents only
```

Only `harnesses/<id>/harness.yaml` is required to run a harness. Every other
entry is optional, including `manifest.yaml`: no command reads it before loading
a harness.

## Identifiers

Harness, policy, and role ids share one rule (`ID_TOKEN_PATTERN`): they start
with a letter or digit, contain only letters, digits, `.`, `_`, and `-`, and
never contain `..` or a path separator. An id is also its directory or file
name, so `harness.yaml` must declare the same id as its directory, and a policy
that declares `id:` must match its file name.

## Entries

### `manifest.yaml`

Parsed by `loadManifest` and validated against `schemas/manifest.schema.json`.
Only tests call `loadManifest` today. `loadHarness` and the code-review lookup
go straight to `harnesses/<id>/harness.yaml`, so the manifest does not decide
which harnesses run. Removing an id from `enabled.harnesses`, or deleting the
file, does not disable that harness.

```yaml
specVersion: "0.2"
enabled:
  harnesses:
    - code-review
```

The schema says each id in `enabled.harnesses` names a
`harnesses/<id>/harness.yaml`, and a missing file parses as an empty manifest
with nothing enabled. The manifest key is camelCase `specVersion`;
`harness.yaml` uses snake_case `spec_version`. Supported versions are listed in
`SUPPORTED_SPEC_VERSIONS`.

### `harnesses/<harness-id>/`

Read by `loadHarness`; `harness.yaml` is validated against
`schemas/harness.schema.json`. Required top-level keys: `spec_version`,
`kind: harness`, `harness`, `roles`.

Paths inside the spec resolve relative to the harness directory:

- A role's `prompt_path` resolves against the harness directory unless it is
  absolute. A role sets `prompt` or `prompt_path`, not both.
- `$HARNESS_DIR` in a hook `command` expands to the harness directory.
- `policy: <id>` resolves to `policies/<id>.yaml`.
- A role `ref: <id>` resolves to `agents/<id>/agent.md`.

`agents harness install code-review` copies the packaged harness and its policy
into `~/.agents` and writes `.agents-package-version` next to `harness.yaml`.
The code-review harness compares that marker with the package version to report
drift.

Example with prompt files:
[`examples/incident-triage/.agents/`](../../examples/incident-triage/.agents/).

### `policies/<policy-id>.yaml`

Read by `loadPolicy`; validated against `schemas/policy.schema.json`. Top-level
keys: `id`, `description`, `capabilities`, `limits`, `confirmations`.

### `agents/<role-id>/agent.md`

Read by `loadReferencedRoleFiles`. Files load only when a harness role
references them with `ref:`, so a broken role file that nothing references
cannot break an unrelated harness. A missing referenced file is an error.

### `knowledge/`

Read by the `knowledge` and `knowledge-search` context providers in
[`packages/context`](../../packages/context/README.md) (ADR 0022). Unlike every
other entry, the store is read from the workspace being worked on, not from the
resolved `.agents/` tree: the default path is `<workspace>/.agents/knowledge`,
and a provider `path` param must stay inside the workspace. A `knowledge/`
directory under `--agents-dir`, `~/.agents`, or the packaged tree is never read.

Notes are Markdown under `knowledge/**/*.md`, flat or in per-id directories,
with frontmatter `id` (required), `context` (`auto` | `search-only`), `tags`,
`title`, and `updatedAt`. For an example, see
[`examples/incident-triage/fixture/.agents/knowledge/`](../../examples/incident-triage/fixture/.agents/knowledge/):
it sits in the fixture workspace, not in the example's `.agents/` tree.

### `rules/`

Human- and agent-facing Markdown that holds the canonical wording for repo rules
(commit headers, pre-commit checks, ADR authoring, model routing). No loader
reads this directory; `AGENTS.md`, the PR template, and CI configs link to it.
Tools that do not discover `.agents/` need a pointer in `AGENTS.md`.

### `schemas/`

Published JSON Schemas for `manifest.yaml`, `harness.yaml`, and policy files.
ADR 0015 makes them normative. The loader enforces byte-identical copies in
`packages/harness-config/src/`, and `tests/harness-config.test.ts` fails if the
two drift. Edit both together.

### `skills/` (user-global)

`agents skills install` writes playbooks to `~/.agents/skills/<skill-id>/`.
Repository `.agents/` trees do not use this directory.

### Unsupported directories

Nothing loads these directories, though related conventions (dotagents,
AGENTS-1) define them. ADR 0015 dropped AGENTS-1 conformance as a goal.

- `prompts/` at the top level, including `base.md`, `project.md`, and
  `snippets/`: prompts live in `harnesses/<id>/prompts/` or in role-file bodies.
- `tasks/`: scheduling is configured through `agentsd` and `WORKFLOW.md` (ADR
  0003).
- `scopes/`: path-based overrides do not exist; resolution uses one tree.
- `state/`: no local, uncommitted selection layer exists.
- `harnesses/<id>/hooks/`: no directory is scanned. A hook runs only when
  `harness.yaml` names its command, which `$HARNESS_DIR` can point into.

## Where `.agents/` is found

`agents code-review` uses the first directory that contains
`harnesses/code-review/harness.yaml`:

1. an explicit `--agents-dir` (env `AGENTS_CODE_REVIEW_AGENTS_DIR`), which skips
   the lookup below
2. `<workspace>/.agents/`
3. `~/.agents/` (`$HOME` first, then the OS home directory)
4. the `.agents/` shipped inside the installed `@aguil/agents` package

`agents policy-eval` takes `--agents-dir`, then `AGENTS_AGENTS_DIR`, then
`./.agents`.

Resolution picks one tree and never merges two. Policies and role files load
from the same tree as the harness, so a workspace harness does not inherit
policies from `~/.agents`.

A workspace tree is untrusted because a `--pr` worktree can supply it. The
code-review harness refuses a workspace `harness.yaml` that declares `execution`
or a `shell-command` context provider, since both can run commands on the host.
To use either, install the harness to `~/.agents` or pass `--agents-dir`.

## Related

- [code-review/configuration.md](code-review/configuration.md): the code-review
  config files that sit beside `.agents/`
- ADR 0006: the first `harness.yaml` spec and single-file resolution
- ADR 0015: the project-local harness spec and its normative schemas
