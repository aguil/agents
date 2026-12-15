# Agent playbooks (skills)

Portable Markdown playbooks for workflows that use the **`agents`** CLI (for
example `agents code-review` and `agents triage`). They follow the
[Agent Skills](https://agentskills.io/) layout (`SKILL.md` per skill directory)
so they can be copied or symlinked into tool-specific skill roots.

**Install scope:** **`agents skills install <id>`** copies the whole
**`skills/<id>/`** directory, including subdirectories such as **`references/`**
or **`scripts/`**, into **`~/.agents/skills/<id>/`**. It records the files it
wrote in **`.agents-install.json`**; a reinstall removes listed files that the
new version dropped and leaves any other file alone. pnpm 12.24 and later can
link these skills instead; see
[From pnpm](https://github.com/aguil/agents/blob/main/docs/guide/install.md#from-pnpm-links-skills).

| Playbook                                   | Directory                                                      |
| ------------------------------------------ | -------------------------------------------------------------- |
| Self-review checks (draft → ready)         | [self-review-checks/SKILL.md](self-review-checks/SKILL.md)     |
| Code review (assignments → harness → post) | [code-review/SKILL.md](code-review/SKILL.md)                   |
| PR feedback response (author threads)      | [pr-feedback-response/SKILL.md](pr-feedback-response/SKILL.md) |
| Skill authoring (create, revise, test)     | [skill-authoring/SKILL.md](skill-authoring/SKILL.md)           |

**Check CLI vs playbooks:** **`agents doctor`** (see
**`agents doctor --help`**). **Install (supported path):** from a checkout or
after `npm install -g @aguil/agents`, run **`agents skills install`** (all
manifest skills) or **`agents skills install <id>`** (see
**`agents skills --help`**). Manifest: [skills.json](skills.json).

For where hosts load skills from, see vendor docs (paths are on the operator’s
machine or workspace): [Cursor Agent Skills](https://cursor.com/docs/skills),
[Claude Code skills](https://docs.anthropic.com/en/docs/claude-code/skills),
[OpenCode config](https://open-code.ai/en/docs/config).

## Sources for `skill-authoring`

`skill-authoring` is original text. Its approach draws on these sources:

| Source                                                                                                                     | Ideas used                                                    | License                         |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------- |
| [Agent Skills specification and guides](https://github.com/agentskills/agentskills/tree/main/docs)                         | Format limits, gotchas, output evals, trigger testing         | Docs CC-BY-4.0, code Apache-2.0 |
| [OpenAI Codex `skill-creator`](https://github.com/openai/codex/tree/main/codex-rs/skills/src/assets/samples/skill-creator) | Scope, restraint, testing in proportion to risk               | Apache-2.0                      |
| [Superpowers `writing-skills`](https://github.com/obra/superpowers/tree/main/skills/writing-skills)                        | Baseline first, matching wording to the failure, descriptions | MIT                             |
| [Anthropic `skill-creator`](https://github.com/anthropics/skills/tree/main/skills/skill-creator)                           | With and without runs, human review, blind comparison         | Apache-2.0                      |
| [Sentry `skill-writer`](https://github.com/getsentry/skills/tree/main/skills/skill-writer)                                 | Change before adding, isolating vendor features               | Apache-2.0                      |
| [Matt Pocock `writing-for-agents`](https://github.com/mattpocock/skills/tree/main/skills/productivity/writing-for-agents)  | Completion checks, pruning                                    | MIT                             |
