# Host reference

Open this file before choosing where to install a skill, adding a frontmatter
field beyond `name` and `description`, or starting a fresh-context run on a
specific agent CLI. Everything vendor-specific in this skill lives here.

Each entry names the page it came from and the date it was read. Hosts change
these details often. Before relying on an entry, re-read the linked page; if it
disagrees, trust the page and update this file.

## Shared location

The Agent Skills client guide recommends scanning `.agents/skills/` at project
level and `~/.agents/skills/` at user level, alongside each client's own
directory, and says project skills override user skills on a name collision.
Most hosts below read `.agents/skills/`; Claude Code does not.

Source:
[Adding skills support](https://agentskills.io/client-implementation/adding-skills-support),
read 2026-12-15.

The [specification](https://agentskills.io/specification) (read 2026-12-15)
defines the portable fields: `name` and `description` (required), `license`,
`compatibility`, `metadata` and `allowed-tools` (experimental). Any other field
is host-specific.

## Hosts

Paths are project / user. "Hide" means keeping the model from loading the skill
on its own while a user can still invoke it.

### Claude Code

- Paths: `.claude/skills/` / `~/.claude/skills/`. Does not read
  `.agents/skills/`.
- Invoke: `/skill-name` at the start of a message.
- Fresh run: `claude -p "<prompt>"`. A prompt starting with `/skill-name`
  invokes that skill.
- Hide: `disable-model-invocation: true`. `user-invocable: false` does the
  reverse and removes it from the `/` menu.
- Other fields include `allowed-tools`, `when_to_use`, `argument-hint`, `model`,
  `context` and `paths`.
- Source: <https://code.claude.com/docs/en/skills> and
  <https://code.claude.com/docs/en/headless>, read 2026-12-15.

### Codex

- Paths: `.agents/skills/` from the working directory up to the repo root /
  `~/.agents/skills/`. Also `/etc/codex/skills/` and bundled system skills.
  Follows symlinked skill folders.
- Invoke: `$skill-name`, or pick one from `/skills`.
- Fresh run: `codex exec "<prompt>"`. The page does not say whether skills load
  in this mode. Source: <https://learn.chatgpt.com/codex/non-interactive-mode>,
  read 2026-12-15 from a summary of the page.
- Hide: `policy.allow_implicit_invocation: false` in a sidecar
  `agents/openai.yaml` inside the skill directory. Disable entirely with a
  `[[skills.config]]` entry and `enabled = false` in `~/.codex/config.toml`.
- Source: <https://learn.chatgpt.com/docs/build-skills> (the target of
  developers.openai.com/codex/skills), read 2026-12-15 from a summary of the
  page, not a verbatim copy.

### Grok Build

- Paths, Agents Window: `.agents/skills/` and `.cursor/skills/` /
  `~/.agents/skills/` and `~/.cursor/skills/`.
- Paths, terminal (`grok`): `.grok/skills/` / `~/.grok/skills/` and
  `~/.agents/skills/`. `~/.agents/skills/` is the only directory both read.
- Also reads `.claude/skills/` and `.codex/skills/`, at both levels.
- Invoke: type `/` in Agent chat and pick the skill.
- Fresh run: the terminal app supports headless runs; the flag was not on the
  skills page.
- Hide: `disable-model-invocation: true`. Other fields: `paths`, `icon`,
  `color`, `metadata`.
- Source: <https://docs.grok.com/build/agents-window/skills>
  (cursor.com/docs/skills redirects there), read 2026-12-15.

### OpenCode

- Paths: `.opencode/skills/`, `.claude/skills/`, `.agents/skills/`, searched
  from the working directory upward / `~/.config/opencode/skills/`,
  `~/.claude/skills/`, `~/.agents/skills/`.
- Invoke: `@skill-name` in the prompt.
- Fresh run: `opencode run "<prompt>"`.
- Hide: `disable-model-invocation: true`, or `metadata` key
  `opencode/autoinvoke: false`. A `deny` permission rule for the skill hides it
  and blocks loading.
- Source: <https://opencode.ai/docs/skills> and <https://opencode.ai/docs/cli>,
  read 2026-12-15.

### Gemini CLI

- Paths: `.gemini/skills/` or `.agents/skills/` / `~/.gemini/skills/` or
  `~/.agents/skills/`. The `.agents` alias wins within the same level.
- Invoke: no explicit syntax found; the model activates skills after the user
  consents. `/skills list`, `/skills reload`, `/skills enable|disable <name>`.
- Fresh run: `gemini -p "<prompt>"`. The docs do not say whether skills load in
  this mode.
- Hide: none found. `/skills disable <name>` turns a skill off.
- Source: <https://geminicli.com/docs/cli/skills/> (last updated 2026-04-30) and
  <https://geminicli.com/docs/cli/headless/> (last updated 2026-03-10), read
  2026-12-15. The site says Antigravity CLI replaced Gemini CLI for unpaid and
  Google One users on 2026-06-18.

### GitHub Copilot

- Paths: `.github/skills/`, `.claude/skills/` or `.agents/skills/` /
  `~/.copilot/skills/` or `~/.agents/skills/`.
- Invoke: name `/skill-name` in the prompt.
- Fresh run: not found on the pages read.
- Hide: none found. `copilot skill disable <name>` turns a skill off.
- Other fields: `license`, `allowed-tools`.
- Source:
  <https://docs.github.com/en/copilot/concepts/agents/about-agent-skills> and
  <https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-skills>,
  read 2026-12-15.

## Running without the skill

For a without-skill run, the skill must be absent from every directory the host
reads, including the compatibility ones above. Check by asking the fresh run to
list the skills it can see before giving it the task, or use the host's command
for listing skills. A skill left in `~/.agents/skills/` is visible to most hosts
even when you removed it from the host's own directory.
