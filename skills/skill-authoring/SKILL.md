---
name: skill-authoring
description: >-
  Create, revise and test agent skills (SKILL.md) that work across coding
  agents. Use when asked to write a skill, turn a workflow or correction into
  one, fix a skill that triggers wrongly or gets ignored, or check whether a
  skill helps.
---

# Skill authoring

A skill is worth shipping only if an agent does measurably better with it than
without it. Every step below ends on a check you can verify before moving on.
When you revise an existing skill, the old version plays the part of the
baseline.

## 1. Decide whether a skill is the right home

Look for an existing skill that already covers the request, in the repo's skill
directories and in any skill manifest. Prefer improving it over adding a
neighbor that competes for the same triggers.

Then route the request:

- A rule a machine can check (format, naming, forbidden imports, file layout)
  belongs in a linter, test, hook or script. A skill can call that tool, but
  should not restate its rule.
- A convention every task in the repo needs belongs in the repo's always-on
  instruction file (for example `AGENTS.md`), not in a skill that loads only on
  a trigger.
- A procedure that some tasks need, with judgment calls a tool cannot make,
  belongs in a skill.

**Done when:** you can name the existing skill you will change, or say why none
fits, and say why a tool or the always-on file is the wrong home. If the answer
is "a linter" or "the instruction file", stop and tell the user instead of
writing a skill.

## 2. Collect real material

Work from what actually happened: the current conversation, the user's
corrections, docs, incident notes, review comments and past fixes. Each
correction a user had to make is a candidate gotcha.

Ask the user only about gaps that would change what you write, such as which of
two conflicting practices is current. Do not ask about anything you can read in
the repo.

**Done when:** you have a list of concrete failures or decisions the skill must
change, each traced to a source.

## 3. Run a baseline

Give a fresh-context run a realistic task that the skill is meant to improve,
without the skill. A fresh-context run is a session that has not seen this
conversation: a subagent, a separate CLI session, or a person starting a new
session. Running the task yourself does not count, because you already know the
answer you are looking for.

The baseline must be able to make the mistake you are testing for. Give it the
same tools and the same point in the task where the original failure happened:
if the user caught the agent declaring work done before a check, the run has to
be able to run commands and reach "done". A run that can only describe a plan
never faces that moment, so its success tells you nothing.

Record what the run gets wrong, in its own words where you can. For a narrow
factual edit to an existing skill (a renamed flag, a moved path), a structural
check replaces the baseline: confirm the old fact is gone and the new one is
correct.

**Done when:** you have the baseline output saved and a list of its failures. If
a baseline that could have made the mistake does the task well, stop and report
that the skill is not needed. If the baseline could not reach the point of
failure, or no fresh-context run is available, continue but mark the skill
**untested** in your report.

Read `references/evals.md` before writing test cases, grading, or testing
whether the description triggers.

## 4. Draft

Write for the failures you saw, and assume a capable reader. Leave out what any
competent agent already does and what it can find by reading the repo or
`--help`.

Frontmatter carries `name` and `description` only, unless the user targets one
host on purpose. `name` is lowercase letters, digits and single hyphens, at most
64 characters, and matches the directory name. `description` is at most 1,024
characters.

Match the wording to the failure:

| Failure in the baseline                              | What to write                                                                             |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Output has the wrong shape                           | Describe the output you want, part by part. Prohibitions tend to make this worse.         |
| A required element is missing                        | Add a required slot to the template or report format.                                     |
| Behavior should depend on the situation              | Key it to something observable ("if the diff touches migrations"), not "when it matters". |
| The agent knows the rule and skips it under pressure | State a hard rule, and name the shortcut it will be tempted to take.                      |
| Anything else                                        | Explain the reason. An agent that knows why can handle cases you did not list.            |

Write the description as one clause on what the skill does, then the situations
that should trigger it, in the words a user would use. Do not summarize the
workflow in the description: agents that see the steps there tend to follow the
summary and skip the body.

Keep in `SKILL.md` what every run needs. Move material that only some runs need
into `references/`, and say exactly when to open each file ("Read
`references/x.md` before Y"). Keep references one level deep.

Add a **Gotchas** section for facts about this environment that a capable agent
would get wrong: the flag that silently does nothing, the path that moved, the
check that passes locally and fails in CI. These are often the most valuable
lines in a skill. Keep them in `SKILL.md`, not in a reference file.

**Done when:** every failure from step 3 maps to a line in the draft, and every
reference file has a sentence saying when to open it.

## 5. Test with the skill

Run the same prompts as the baseline in a fresh context, this time with the
skill available. When revising, run the old and new versions side by side.

Compare the outputs against the failures you recorded. A difference you cannot
point to in the output is not an improvement.

**Done when:** each recorded failure is fixed in the with-skill output, with
quoted evidence, and nothing that passed before now fails. If a failure
persists, go back to step 4 for that failure only.

## 6. Prune

Read the skill line by line and delete any sentence that would not change what
an agent does. Before adding a rule to fix a remaining failure, try to replace,
narrow, move or delete an existing one. Two places that say the same thing will
drift apart; keep one.

**Done when:** you have re-run the tests after pruning and they still pass.

## 7. Validate and register

- Frontmatter parses, `name` matches the directory, and both fields are within
  their limits.
- Every relative link resolves. Every script runs and is executable.
- The repo's own registration steps are done: manifest entries, index tables,
  install commands. Find them by looking at how an existing skill is registered.

**Done when:** each item above is checked, and your report to the user lists the
baseline failures, the with-skill results, and anything left untested.

## Host-specific features

Some hosts read extra frontmatter fields or sidecar files, for example to hide a
skill from automatic use. Use them only when the user asks for a skill that
targets that host, and keep the core instructions working without them. Read
`references/hosts.md` before choosing an install location, adding any field
beyond `name` and `description`, or starting a fresh-context run on a specific
agent CLI.

## Gotchas

- A skill directory that is a symlink may belong to a package manager. Edit the
  source it points to, not the link target in a store or cache.
- Hosts load the description of every installed skill into each session. A long
  or vague description costs context everywhere and pulls the skill into
  unrelated tasks.
- An agent often skips a skill for a task it believes it can do alone. A test
  prompt that is too easy will show the skill as unused even when the
  description is fine.
- Testing in the authoring context always looks like success. Only a fresh
  context tells you whether the written skill carries the knowledge.
