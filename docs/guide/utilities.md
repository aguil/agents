# agents doctor and agents skills

Utility commands for verifying the installation and managing portable skill
playbooks.

---

## agents doctor

Verifies that the running `agents` CLI semver satisfies the `minAgentsVersion`
constraint for each bundled skill in `skills/skills.json`.

```bash
agents doctor
```

Exits `0` when all skills are compatible with the installed CLI version. Exits
non-zero when any skill requires a newer version.

**Environment:**

| Variable     | Description                                                                       |
| ------------ | --------------------------------------------------------------------------------- |
| `AGENTS_CLI` | Path to the `agents` launcher for the version probe (default: `agents` on `PATH`) |

Use `agents doctor` after upgrading the CLI or after adding a new skill to
confirm compatibility before use.

---

## agents skills

Manage portable agent skill playbooks from `skills/`.

### Subcommands

#### `list`

Print the skills manifest (`skills/skills.json`):

```bash
agents skills list
```

#### `install [skill-id]`

Copy one or all skill directories into `~/.agents/skills/<id>/`:

```bash
# Install all manifest skills
agents skills install

# Install a single skill by ID
agents skills install pr-feedback-response

# List the files it would copy and remove, without writing
agents skills install --dry-run
```

Canonical skill playbooks live under `skills/<id>/` in the `aguil/agents`
repository. Install copies every file in that directory, including
subdirectories, to `~/.agents/skills/<id>/` and keeps executable bits.

It records the copied files in `~/.agents/skills/<id>/.agents-install.json`. A
reinstall removes listed files that the new version no longer ships and leaves
files that are not on the list, such as your own notes. The first install over
an older copy has no list, so it overwrites shipped files and removes nothing.

If `~/.agents/skills/<id>`, or a directory inside it, is a symlink, install
refuses that skill and changes nothing there. pnpm-linked skills are symlinks.
When installing all skills, the others still install and the command exits 1.

### Skill compatibility

Run `agents doctor` after `agents skills install` to confirm that the installed
CLI version meets each skill's `minAgentsVersion` requirement.

## Related

- [install.md](install.md) — installing the `agents` CLI
- [skills/](../../skills/) — canonical skill playbooks in this repository
