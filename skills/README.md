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

**Check CLI vs playbooks:** **`agents doctor`** (see
**`agents doctor --help`**). **Install (supported path):** from a checkout or
after `npm install -g @aguil/agents`, run **`agents skills install`** (all
manifest skills) or **`agents skills install <id>`** (see
**`agents skills --help`**). Manifest: [skills.json](skills.json).

For where hosts load skills from, see vendor docs (paths are on the operator’s
machine or workspace): [Cursor Agent Skills](https://cursor.com/docs/skills),
[Claude Code skills](https://docs.anthropic.com/en/docs/claude-code/skills),
[OpenCode config](https://open-code.ai/en/docs/config).
