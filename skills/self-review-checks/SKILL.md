---
name: self-review-checks
description: >-
  PR author checklist to move a change from Draft to Ready for review: gates,
  `agents code-review` / `agents triage`, one commit per actionable finding, a
  constraint trace against the plan's acceptance criteria, and a six-part work
  report. Empty triage `items` is the automation bar — merged-config-only
  code-review; no fabricated adapter overrides.
---

# Self-review checks (draft → ready for review)

Use this playbook while the PR is still **Draft**: exercise agent harnesses,
clear or document review/triage output, and only then mark the PR **Ready for
review** (not merge).

**Agents following this skill:** Do **not** invent or override adapter or model
settings (`--adapter`, `--model`, binary paths, argv templates). Use whatever
the merged CLI resolution already applies: harness defaults, then user
**code-review config** under the XDG config directory (typically
**`~/.config/agents/code-review/config.json`** on Unix,
**`%USERPROFILE%\.config\agents\code-review\config.json`** on Windows), optional
copied **`agents-code-review.config.example.json`** →
**`.agents-code-review/config.json`** (repo‑allowed knobs only), then the
optional per-checkout **`.agents-code-review/config.local.json`** (the same
repo‑allowed knobs), then a **`--preset`** the operator named, then
**`AGENTS_CODE_REVIEW_*`**, and explicit flags **only if the user supplied
them**. **Do **not** add **`--dry-run`** (or drop it) on your own**—mirror
whatever the operator specified for this session (normal **`runs/`** output vs
**`--dry-run`** scratch). Mirrors real operator workflow; see the published
Agents **code-review** documentation for configuration merge order.

## Goal

**Primary outcome:** the PR author is satisfied the branch is ready to leave
**Draft** for **Ready for review**—local gates green, review/triage artifacts
honest, and findings either fixed or explicitly dispositioned.

Run the repository's documented verification gates before you treat the tree as
trusted. Then run the repository's configured review harness, ingest the
findings into a triage queue, fix the actionable items one at a time, and repeat
until the queue is empty or the remaining items are explicitly documented.

Produce the downstream queue with
**`agents triage --from code-review --workspace .`**, pointing at
**`result.json`** (**`--result …`** when you are not relying on workspace
default discovery). **You are done when **`items`** in that triage envelope is
empty.**

Verify in **`triage-queue.json`** under
**`.agents-triage/<producerShort>-<hash12>/`**, a scratch **`--output`**, or
**`--stdout --format json`** (same **`items`** field everywhere).
**`agents code-review`** persists **`findings`** in **`result.json`**; ingest
copies each one into triage **`items`**, which you drain via fixes or explicitly
sign off in notes. The one exception is a finding the reviewer checked and could
not reproduce: ingest lists it in **`omitted`** with a **`reason`**
(`not_reproduced`). So **`items.length + omitted.length`** equals
**`findings.length`**, and a finding missing from **`items`** is in
**`omitted`**.

If the envelope has no **`omitted`** list, an older CLI wrote it, and that CLI
left untested findings out without saying so. Work from **`findings`** in
**`result.json`** instead: an empty **`items`** does not show that you are done.

### Marked items

An item with **`source.unsubstantiated: "true"`** is one the reviewer did not
prove: it could not run the check (`validationStatus: "not_run"`), or it cited
no evidence. That says something about the review, not about whether the defect
is real. Treat it like any other item: reproduce it, then fix it, or give it a
disposition (**§4**) that says what you checked. Never drop an item because it
is marked.

## Reporting work done

Use **one repeatable shape** for status updates (PR replies, agent session
wrap-ups, checkpoints). Prefer **facts from artifacts** over paraphrase.

1. **Gates:** Each verification step the checkout documents (README,
   `AGENTS.md`, `CONTRIBUTING.md`, CI config, or scripts you were told to run) —
   pass/fail per step, and whether the scope was the full documented suite or an
   intentional narrower pass (say which).
2. **Code-review:** Exact command/recording (replay path if replay); note
   whether **`--dry-run`** was used; **`runId`** from **`result.json`** (or CLI
   summary line); absolute path to **`result.json`**; **`findings.length`**;
   enumerate producer findings — at minimum each **`finding.id`** and
   **`finding.title`** (add **`severity`** if useful). Optionally paste or point
   to **`report.md`** under the same run directory.
3. **Triage:** Absolute path to **`triage-queue.json`** (and slug dir or
   **`--stdout`** ingest); **`items.length`** and **`omitted.length`**, which
   add up to **`findings.length`**. When **`items.length > 0`**, line up
   **`items[].id`** + **`items[].title`** with the **`findings`** list, and say
   which items are marked **`unsubstantiated`**. List each **`omitted`** entry
   with its **`reason`**.
4. **Disposition:** **`items.length === 0`** on the **final** pipeline, **or**
   for every **`item`/finding left**, state **`false_positive`**,
   **`accepted_risk`** (+ ADR/issue), or **`deferred`** (+ ticket) in the same
   report.
5. **Commits:** For each **code** remediation, **`finding.id`** (or duplicate
   set) → **revision/bookmark/git SHA** mapping.
6. **Constraint trace:** The criteria file's path (the local
   `.agents-code-review/criteria/` path, unless the criteria are committed or
   reachable by URL), then one entry per row from
   [Constraint trace](#constraint-trace-against-acceptance-criteria): row `id`,
   the quoted code that implements it (`file:line`), and the test that fails if
   it is violated. When no plan or hand-off with acceptance criteria exists, say
   so here in one line. Leaving §6 out is not the same as having nothing to
   trace.

Intermediate checkpoints (baseline, mid-fix) should still cite **§2–3**
(**`findings.length`**, **`items.length`**, paths) even if §4–6 is “in
progress.”

## Repeat until ready for review

1. Run an automated review (or replay) and capture artifacts.
2. Normalize what needs attention into a stable queue you can scan or diff.
3. For **each** review finding that actually needs a code or test change,
   implement the fix and **record it as its own commit** (never batch unrelated
   findings into one commit).
4. Complete the
   [constraint trace](#constraint-trace-against-acceptance-criteria) for **§6**.
   Any code or test it forces is a fix like the ones above, with its own commit.
5. Re-run the same verification the project documents after the fixes and the
   trace, and before pushing, so trace fixes are gated too.
6. Repeat until a final **code-review → triage ingest** pass yields
   **`items: []`** on the envelope and your gates stay green, then finalize
   [Reporting work done](#reporting-work-done) **§§1–6** from that pipeline.

## Prerequisites

- Shell at the repository root.
- The repository's documented build, test, lint, and review commands.
- Whatever review harness/configuration the repository already uses; do not
  invent adapter, model, or dry-run defaults.

## Commands you will actually use

### Repo verification gates

Run the repository's documented verification commands in the order that best
matches the checkout's guidance. Typical examples include:

- typecheck / compile
- lint / formatting
- unit tests
- a combined `check` or CI-shaped verification command if the repo defines one

If the repository has a narrower, documented scope for the touched files, use
that for the first pass, then run the broader gate before considering the work
complete.

### Run or replay code review

Use the repository's configured review harness or review command if one exists.
Follow the merged configuration and any workspace-local docs; do not invent
adapter, model, or dry-run defaults. Use `--strict` for code-review runs unless
the user explicitly provided a different invocation, and include `--log summary`
so review runs produce concise diagnostics/observability output.

Capture the review artifact path and the resulting findings list, then ingest
those findings into the repository's triage queue surface.

**`--pr` on full harness runs:** When you pass **`--pr <n>`** to
**`agents code-review`** (the main harness, not **`inbox`** subcommands), the
CLI checks out the PR head in a **detached git worktree** under
**`.agents-code-review/worktrees/<uuid>`** so your primary **`--workspace`**
checkout keeps its current branch. File reads for the review use that worktree;
**`runs/`**, **`result.json`**, and related output still land under
**`.agents-code-review/`** on the workspace root you passed—the same anchor as
runs without **`--pr`**.

### Build a triage queue from review output

Ingest the review output into the triage queue format the repository expects.
Use the queue's `items` field as the work surface and treat `items.length === 0`
as the acceptance bar.

Never commit `.agents-code-review/` contents (or legacy `.review-agent/`). Treat
those trees as disposable review output only; if they become tracked or appear
in a branch diff, remove them from the tree before committing or pushing.

## One commit per actionable finding (required)

When you **change** the repo in response to a review finding (production code,
tests, or harness behavior—not merely closing a false positive in your notes),
treat that finding as a unit of work:

- **Exactly one commit** should contain the changes that address **one** such
  finding. Do not mix fixes for multiple findings in the same commit. Commits
  remediate **`code-review` producer findings**; the recomputed triage
  **`items`** list only goes empty afterward when those producer rows were fixed
  or explicitly documented.
- If you skip a finding (false positive, out of scope, ticket filed), **no
  commit** is required for it; document the reason in the PR or your notes.
- If two findings collapse to the **same** minimal fix (true duplicate), one
  commit is allowed; state both finding identifiers in the commit body so
  reviewers can see the mapping.
- Use a message that makes the mapping obvious (follow the checkout’s documented
  commit conventions when applicable), and when rewriting or refining a fix
  commit message include the finding `id` or title, what is being addressed, how
  it is being addressed, and the full text of the finding in the body.
- When a remediation is a **breaking** change and the checkout uses Conventional
  Commits, the header must be `type(scope)!:` with `!` immediately before `:`
  (never `type!(scope):`), and the body should include a `BREAKING CHANGE:`
  footer describing the break. Release tooling that parses conventional commits
  can silently drop a commit whose header is malformed.
- Version control particulars (`jj`, `git`, bookmarks, describe flags) follow
  the **checkout’s** `AGENTS.md` and your usual workflow; the rule above is
  independent of tooling.

## Constraint trace against acceptance criteria

Review and triage catch defects. They do not catch a change that passes every
test and still diverges from what its plan decided, because nothing in them
knows what the plan decided. A hash that had to be stable under map-insertion
order, or a fallback whose rule had a condition, can both regress without a
single test noticing. The trace makes you check each decision against the code
before a reviewer has to.

**When it applies:** a plan, design note, or hand-off message for this change
records acceptance criteria or binding constraints. If none exists, skip the
trace and say so in **§6**.

**Input:** the rows the change touches, as an acceptance-criteria file in the
Agents format. If the plan only has a table or prose, write the file first,
under the workspace's `.agents-code-review/criteria/` directory (for example
`.agents-code-review/criteria/<pr-or-stack>.json`), next to the other review
artifacts. Do not add it to the plan's repository: the file is review input, and
`.agents-code-review/` is never committed. Point `source` at the plan section
the rows come from, so a reader can trace them. The code-review `conformance`
role reads the same file through `--criteria`, so you write the rows once.

```json
{
  "version": 1,
  "source": "docs/plans/hashing.md#slice-3",
  "criteria": [
    {
      "id": "AC-1",
      "statement": "The fallback uses stored values when they are non-empty.",
      "check": "diff",
      "required_tests": ["fallback returns stored values when present"]
    }
  ]
}
```

The rules, all enforced; any violation rejects the whole file:

- Top-level keys are `version` (must be `1`), optional `source` (non-empty
  string), and `criteria` (non-empty list). No other keys.
- Row keys are `id`, `statement`, optional `check`, and optional
  `required_tests`. No other keys, so `requiredTests` or a typo is an error, not
  "no tests".
- `id` is unique in the file, starts with a letter or digit, and uses only
  letters, digits, `.`, `_`, and `-`.
- `statement` is a non-empty string. Copy each condition into it: "use stored
  values when non-empty" is a different rule from "use stored values".
- `check` is `diff` (the default) or `runtime`.
- `required_tests` is a list of non-empty strings.

The full specification is
[acceptance-criteria.md](https://github.com/aguil/agents/blob/main/docs/harnesses/code-review/spec/acceptance-criteria.md)
in the Agents repository.

**For each row:**

1. Quote the code that implements it, with `file:line`.
2. Name the test that fails if the row is violated. For a row with
   `required_tests`, that is each listed test, present in the change. Make sure
   the test checks the property itself, not something next to it. A determinism
   test that never varies insertion order does not cover "stable under insertion
   order".

A row with no implementing code, or with no test that would fail if it were
violated, is a finding. Fix it before marking Ready: change the code, or add the
test. Record each fix as its own commit and map it in **§5** under the row `id`.
A row you genuinely cannot test (behaviour only visible in production) goes in
**§6** as `unverifiable`, with what would settle it, so a reviewer can decide;
it is not silently dropped.

**Reviewer-side check:** when the trace applies and the operator's review
invocation does not already supply criteria, suggest adding `--criteria <file>`
to **`agents code-review`**. For a file under `.agents-code-review/criteria/`,
that flag is the only option: an `Acceptance-Criteria: <path>` line in the PR
description resolves only files committed inside the reviewed workspace. Suggest
that line only for criteria committed in the repository or reachable by a URL on
the same host and owner as the tracked remote. The harness then reports each row
as satisfied, unsatisfied, or unverifiable, and turns the last two into findings
that triage picks up like any other. It does not replace the trace: the trace
runs before review and is yours to fix. This step needs an Agents CLI with the
conformance role: if `agents code-review --help` does not list `--criteria`,
skip the suggestion and keep the trace. The trace itself needs no particular CLI
version.

## A tight manual checklist

- [ ] **Baseline:** Project-documented verification (build, lint, tests, etc.)
      green on your branch; note pass/fail in your **work report §1**.
- [ ] **Review:** run `agents code-review` (or replay) with a realistic
      workspace **using merged config** (no skill-invented `--adapter` /
      `--model`); capture **`runId`**, **`result.json`** path, and full
      **`findings`** list (**`id`**, **`title`**, **`severity`**) → **§2**.
- [ ] **Triage:** `agents triage` into `.agents-triage/...` or a scratch
      **`--output`** dir; capture **`triage-queue.json`** path,
      **`items.length`** and **`omitted.length`** (together they should equal
      **`findings.length`**) → **§3**.
- [ ] **Fix:** address **`findings`** / **`items`** one at a time; **each** fix
      that touches the tree gets **its own commit** (see
      [One commit per actionable finding](#one-commit-per-actionable-finding-required));
      keep each diff minimal; extend **§5** after each remediation commit.
- [ ] **Constraint trace:** for every acceptance-criteria row the change
      touches, quote the implementing code and name the test that fails if it is
      violated; fix any row missing either (one commit each) → **§6**. No plan
      or criteria: say so in **§6**. Do this before re-running the gates, so
      trace fixes are gated and reviewed.
- [ ] **Verify gates:** Re-run the same documented verification after fixes and
      trace fixes; refresh **§1**; rerun **`agents code-review`** when edits are
      broad or touch harness contracts.
- [ ] **Final pipeline:** rerun **`agents code-review`** then
      **`agents triage --from code-review`** (add **`--result …`** when not
      using workspace default **`result.json`**); record fresh **§2**
      (**`findings`**) + **§3** (**`items`**); **`items.length === 0`** on final
      ingest — read **`items`** from
      **`.agents-triage/<slug>/triage-queue.json`**, scratch **`--output`**, or
      parse **`items`** from **`--stdout --format json`** the same way.
- [ ] **Closed-out report:** finalize **§4** (done or documented exits); confirm
      **§5** covers every code change vs **`finding.id`** (or duplicated ids in
      one commit body) and every trace fix vs its row `id`.
- [ ] **Safeguards:** [Stopping endless churn](#stopping-endless-churn) — round
      cap / no item churn / documented exits validated; if stopping early, §2–§4
      still reflects residual **`findings`** / **`items`**.
- [ ] **Optional PR hygiene:** if this work is on GitHub, use your normal PR
      workflow (`gh pr checks`, comment threads, etc.).

## Stopping endless churn

Agents and humans chasing noisy LLM output can spin; cap the churn explicitly.

- **Round cap:** Bound full **review + triage ingest** pipelines per session
  (recommended **three**: baseline → fix pass → final squeeze **after
  substantive commits**). If **`items`** is still non-empty, stop and escalate
  to a human unless they extend budget.
- **No-churn:** Compare serialized **`items`** fingerprints across runs
  (**`id`**, severity, stable title hash — whatever you routinely diff). Stop if
  **`items`** is **unchanged** after new commits (**oscillation**).
- **Diminishing returns:** Two consecutive full pipelines
  (**`agents code-review` + `agents triage`**) where **`items.length`** is the
  same or non-decreasing **without** rationale tied to substantive new commits ⇒
  stop with a concise delta for human triage outside this playbook.
- **Scope freeze:** Declare the bounded change surface beforehand; forbid
  drive‑by refactors enlarging reviewer context.
- **Document exits:** Any remaining **`items`** require categorized human notes
  (false positive / accepted risk / deferred with link)—not silent continuation
  without rationale.
- **Time/token budget:** If wall‑clock exceeds a human-declared ceiling, halt
  with a snapshot of residual **`findings`** / **`items`** (ids + titles) and
  the **`result.json`** plus **`triage-queue.json`** paths — same **§2–§3**
  shape as [Reporting work done](#reporting-work-done).

## Suggested “done for this round”

Compose the **six-part work report** from
[Reporting work done](#reporting-work-done):

- §1 Gates green — every verification step you cite in §1 passed (or call out
  deliberate narrower scope and why).
- §2 Final **`result.json`** with **`findings`** enumerated — if
  **`findings.length === 0`**, say so explicitly; otherwise list **`id` +
  title** (and note **`report.md`** path when handy).
- §3 Final **`triage-queue.json`** (or stdout ingest) — **`items.length === 0`**
  is the automation bar; on fresh ingest **`items`** and **`omitted`** together
  account for every one of **`findings`**.
- §4 **Disposition** — **`items`/findings drained by code**, or each remainder
  tagged **`false_positive`**, **`accepted_risk`** (ADR/issue link),
  **`deferred`** (ticket)—in the report text, not only in stray chat.
- §5 **Commit map** — every remediated **`finding.id`** ties to exactly one
  scoped commit (or one commit listing paired duplicate **`id`** values).
- §6 **Constraint trace** — every acceptance-criteria row has quoted code and a
  failing-if-violated test, or is marked `unverifiable` with what would settle
  it; or one line saying no plan with acceptance criteria exists.

Artifacts (`.agents-triage/…`) are disposable after you excerpt paths and counts
into the report.

## Related playbooks (optional)

If you maintain other Agent Skills elsewhere, wire them by **role**—do not
hard-code machine-specific paths:

- **PR merge readiness** (comments, conflicts, CI loop): install a “babysit PR”
  style skill from your skills collection or dotfiles; open that skill’s
  `SKILL.md` when you need that workflow.
- **CI failure triage** (GitHub Actions logs → local repro): install a “CI
  triage” style skill from your skills collection or internal docs; open its
  `SKILL.md` when Actions is red.

Discover skills with your host’s usual mechanism (for example Cursor’s
[Agent Skills](https://cursor.com/docs/skills) directories or Claude Code’s
[skills](https://docs.anthropic.com/en/docs/claude-code/skills)); use
**`agents doctor`** after installing the Agents CLI to verify semver against the
skills manifest you installed from (for example [skills.json](../skills.json)
when this skill ships beside that file).

## Gotchas worth remembering

- **Code-review automation:** Agents following this playbook must **not** inject
  their own adapter or model defaults (e.g. `fake`). Only honor merged
  config/env and CLI flags the user actually passed—including **never silently
  adding **`--dry-run`**;** use **`agents code-review --workspace …`** as
  instructed.
- **`agents triage` phase 1** only supports `--from code-review` in this
  snapshot; other producers would be future work. (Legacy:
  `agents triage ingest …` is accepted but unnecessary.)
- **`--stdout`** requires `--format json` or `--format toon` (dual file writes
  are the default when `--format` is omitted).
- **Path-based fingerprint:** the default output slug hashes the **normalized
  absolute path** to `result.json`, so moving the file changes the slug
  directory.
- **Review artifacts:** `.agents-code-review/` is local-only output (legacy
  `.review-agent/` may still exist from older CLI versions). Never commit it;
  delete it before finalizing a branch if it shows up in the working tree or
  diff.
- **Workspace rules:** this directory is a project workspace in some setups; if
  you are inside a per-task checkout, also read that checkout’s `AGENTS.md` when
  present.
