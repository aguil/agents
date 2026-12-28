# ADR 0030: `agents triage` keeps findings the reviewer could not substantiate

**Status:** Accepted

**Status history:**

- 2026-12-28 — Proposed.
- 2026-12-28 — Accepted: by the operator, in #328. Decision only; the
  implementation follows against #297. From here this ADR is immutable except
  for these status fields.

**Context:** `agents triage` turns a code review's `result.json` into a queue,
the list of things a person or an agent must clear before the change is ready.
It leaves some findings out of that queue. The envelope it writes does not name
them or say why, and its only trace of them is a count copied from the run's
metadata. A review that found a real bug can therefore look clean (#297).

The findings it leaves out are the _unsubstantiated_ ones. ADR 0019 §3 calls a
finding substantiated when its `validation.status` is `verified` and it cites at
least one `validation.evidence` item. Every other finding is unsubstantiated,
and `builtin:actionable` marks it `unsubstantiated: true` in `result.json`. That
covers three cases:

- `not_run`: the reviewer could not run a check;
- `not_reproduced`: the reviewer ran a check and the problem did not appear;
- `verified`, with no evidence cited.

ADR 0019 §4 kept all three out of run status and out of triage. It did so on
purpose, because reviewers did not yet cite evidence and counting these findings
"would flip most runs from clean to non-empty overnight". It called the
arrangement "a migration mechanism rather than a permanent shape", and asked a
later ADR either to count the findings or to record why they stay out. This is
that ADR.

**The reason for leaving them out of triage has gone.** On 2026-12-28 we read
every `result.json` recorded under `.agents-code-review/` on one development
machine, counted each run once, and left out runs that used the placeholder
adapter. Runs in the older `.review-agent/` directory, the last of them from May
2026, were not counted. That gave 460 runs and 756 findings.

- 95 findings carry the `unsubstantiated` marker. 94 are `not_run`, and one is
  `verified` with no evidence. No finding in any run is `not_reproduced`.
- All 94 `not_run` findings cite evidence. The reviewer looked, and could not
  run the last check.
- 13 of the 95 are critical.
- 32 runs have findings and still give an empty queue. 31 of them are among the
  203 runs since 2026-10-01. Counting these findings in triage would have
  changed about one recent run in seven, not most of them.

A further 372 findings in those runs cite no structured evidence and carry no
marker. All were recorded by early August 2026, around the time ADR 0019 added
both. They are in the queue today, because triage looks only for the marker.

`not_run` often describes the review environment and not the finding. #308
records review roles being refused about a fifth of their tool calls, routine
read-only commands among them. Nothing downstream can tell a blocked check from
a weak finding when the queue drops both without a word.

**Decision:**

1. **Triage counts every code-review finding except a `not_reproduced` one.**
   Every finding in `result.json` becomes an entry in the envelope's `items`,
   unless its `validation.status` is `not_reproduced`. A finding with that
   status is always left out, whatever evidence it cites, because the reviewer
   ran the check and did not see the problem.

2. **The finding's validation decides, not the marker.** Triage applies ADR 0019
   §3's test to each finding's `validation`. A `result.json` recorded before the
   marker existed is therefore treated the same way as a new one.

3. **An unsubstantiated item is marked.** Its `source` carries
   `unsubstantiated: "true"`, beside the `validationStatus` it has today. The
   value is a string because `source` holds only strings. A substantiated item
   has no such key and is otherwise unchanged.

4. **The envelope lists what it left out.** Every code-review envelope carries
   `omitted`, a list that may be empty. Each entry holds the `id`, `title`,
   `severity` and `reason` of one finding that is not in `items`. The only
   `reason` is `not_reproduced`. The entries in `items` and `omitted` together
   account for every finding in the `result.json` the envelope was built from.
   Envelopes built from `pr-feedback` do not change and have no `omitted`.

5. **`schemaVersion` stays 1.** Clauses 3 and 4 add fields and change none, so a
   reader of today's fields keeps working.

6. **Run status does not change.** An unsubstantiated finding still does not
   move it. This leaves a gap, and we accept it: **a run whose only findings are
   unsubstantiated still reports `passed`, even when one of them is critical**,
   as long as nothing else in the run went wrong. They stay out because #297
   asks for them in triage and nowhere else, and because whoever clears the
   queue now sees them.

7. **`agentsd` holds back a review with an untested finding.** By default,
   `agentsd` does not post a review whose triage queue has items. Under clause 1
   an unsubstantiated finding makes the queue non-empty, so the review is held,
   unless the finding is `not_reproduced`. A pull request should not get a
   clean-looking review while an untested finding waits. A workflow that sets
   `publish_with_findings: true` or `require_empty_triage: false` posts as
   before.

8. **What a posted review contains does not change.** ADR 0019 §7 stands:
   unsubstantiated findings are withheld from the pull request, and
   `agents code-review post --include-unsubstantiated` publishes the ones a
   person has read.

9. **Text that states the old rule is corrected.** The reviewer prompts, the
   harness schema's description of `builtin:actionable`, one sentence in
   `report.md`, and the docs, skills and code comments that say these findings
   stay out of the triage queue are changed to say what this ADR decides. Only
   the words about triage change. `report.md` still lists these findings in
   their own section as not counted, which remains true of run status.

10. **`spec_version` stays `0.4`.** ADR 0015 §5 requires an increment when the
    format gains, removes or changes the meaning of a construct.
    `builtin:actionable` marks the same findings as before, and the same harness
    documents load. What changes is how triage, which is not part of the format,
    treats a marked finding.

11. **This replaces ADR 0019 §4 for triage only.** The clause it replaces is
    §4's exclusion of unsubstantiated findings from triage ingest. Clauses 1 to
    4 above take its place. The rest of §4 stands: the findings stay visible in
    `result.json` and `report.md`, both run paths state their count, and run
    status excludes them. Every other decision in ADR 0019 stands.

**Alternatives considered:**

- **Count these findings in run status too**, so that an untested critical
  finding fails the run. This is safer and would close the gap in clause 6.
  Rejected because it goes beyond what #297 asks for and replaces more of
  ADR 0019.
- **Publish the same envelope content as `schemaVersion` 2.** The signal to
  readers would be clearer. Rejected because it breaks any reader that checks
  the version, for a change that only adds fields.
- **Have `agentsd` count substantiated findings only**, so that it posts as
  often as before. Rejected because the pull request would get a clean-looking
  review while an untested finding waits in the queue.
- **Leave the prompts and `report.md` as they are.** Rejected because they would
  tell reviewers and readers something false.

**Consequences:**

- More reviews have a non-empty queue, about one recent run in seven on the
  counts above. An empty queue now means that the review published no finding,
  or only ones it could not reproduce, and `omitted` names those.
- `agentsd` posts less often where posting is turned on. Of the 203 runs since
  2026-10-01, whether or not `agentsd` started them, 73 ended without an error
  or a failure and with an empty queue, which are the run-dependent conditions
  its default rules set before the pull request's own state is checked. 17 of
  those 73 have an unsubstantiated finding and would now be held.
- A reader that takes every item as a tested defect must now read
  `source.unsubstantiated`. An envelope with no `omitted` list is either from
  `pr-feedback` or older than this change, so its absence does not mean that
  nothing was left out.
- A marked item is work to do and not noise. Whoever clears the queue reproduces
  it, fixes it or records why not. Dropping it because it is marked would bring
  back the defect in #297.
- The `not_reproduced` rule has no recorded case behind it. `omitted` is what
  will show whether reviewers start to use that status, and for which findings.
- Reviewers are still refused checks they could have run, so marked items will
  be common until #308 is fixed.
- The prompts lose a warning that a finding with no evidence never reaches the
  triage queue. They still say that it does not count towards run status. Nobody
  has measured whether the new wording changes how often reviewers cite
  evidence.
- ADR 0019 §7 gives as its reason that posting an uncounted finding "would ask a
  human to act on it while the automation ignores it". After this change that
  holds for run status and no longer for triage. The rule in §7 does not depend
  on it: these findings are still unproven, and a pull request comment still
  reaches people who did not run the review.
- This ADR answers ADR 0019's request for triage. For run status it records why
  the findings stay out now. It does not decide whether that is permanent.
- This ADR was written before its implementation. Until that merges,
  `agents triage` still behaves as ADR 0019 §4 describes.

**References:**

- ADR 0015: §5 governs `spec_version` increments.
- ADR 0019: structured finding evidence. This ADR partially supersedes its §4.
- #297: `agents triage` drops a real finding when its validation is `not_run`.
- #308: review roles are refused about a fifth of their tool calls, so findings
  go untested.
