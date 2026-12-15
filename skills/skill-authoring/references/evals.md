# Testing a skill

Open this file before writing test cases, grading outputs, or testing whether a
skill's description triggers. Two separate questions need two kinds of test:

- **Output tests:** once the skill is loaded, does the agent do better?
- **Trigger tests:** does the skill load for the right requests, and stay out of
  the wrong ones?

## Fresh-context runs

Every run below starts from a context that has not seen the authoring
conversation. A subagent, a new CLI session, or a person opening a new session
all qualify. Give the run the task as a user would phrase it, plus any input
files, and nothing about the answer you expect.

Keep the two variants equal in everything except the skill: same prompt, same
input files, same working directory state, same agent and model. When the host
loads skills from a directory, run the without-skill variant in a setup where
that directory does not contain the skill.

If no fresh-context run is possible, say so in your report and label the skill
untested. Do not substitute a run in your own context.

## Output tests

### Cases

Start with two or three cases, each a realistic task drawn from the material you
collected. Good cases come from real failures: the session where the user had to
correct the agent, the review comment that keeps recurring.

Each case records:

- the prompt, worded the way a user would ask;
- input files, if any;
- what a good result contains, written as checkable assertions.

Write assertions after you have seen a baseline output, so they test the
failures that actually occur. "The report lists every changed file" is
checkable. "The report is good" is not.

Store cases and results outside any directory that ships to users.

### Runs

For a new skill, run each case without the skill and with it. When revising, run
the old version and the new version. Output varies between runs, so a single run
per variant shows only large differences. Run each variant at least three times
when the difference you expect is small or the outputs vary a lot.

Save each output with the variant, case and run number in its path, so results
can be compared later without guessing which is which.

### Grading

Grade each assertion as pass or fail, one output at a time.

- When a script can decide (a file exists, JSON parses, a command exits 0, a
  required heading is present), use the script.
- Otherwise, a pass needs quoted evidence from the output. If you cannot quote
  the line that satisfies the assertion, it fails.
- Grade without knowing which variant produced the output when you can: strip
  labels and shuffle before grading, or have a separate fresh-context run do the
  grading.

Then look across results:

- An assertion that passes in both variants does not measure the skill. Replace
  it or drop it.
- A case whose results swing between runs of the same variant is noisy. Add runs
  or tighten the prompt before trusting it.
- If the with-skill variant does not beat the baseline on any case, report that.
  The skill may not be worth shipping.

### Human review

Show the user the paired outputs for each case and ask what is wrong with
either. Their comments outrank your grading. A case with no comments counts as
passing review.

## Trigger tests

These test the description alone.

### Prompt set

Write about 20 realistic prompts:

- about half should load the skill, including some that never name its domain
  directly;
- about half should not, and every one of those should be a near miss: a request
  that shares words or a topic with the skill but needs something else.

Near misses find more problems than unrelated prompts do. For a skill about
writing database migrations, "add an index to the users table" should trigger,
while "explain what this migration does" and "write a seed script" are near
misses that should not.

Make prompts realistic: include file names, partial context and the casual
wording users actually type. A prompt that is trivially easy may not load any
skill, because agents tend to skip skills for tasks they can do alone.

### Split and runs

Hold back about 40% of the prompts, keeping the mix of should and should-not
prompts the same in both parts. Edit the description using failures from the
other 60% only. Run every prompt three times and record how many runs loaded the
skill.

A should-load prompt passes when it loaded in at least two of three runs. A
should-not prompt passes when it loaded in at most one.

### Revising the description

1. Run the full set and note failures in the working 60%.
2. Change the description to fix them. Prefer rewording a trigger over adding
   one, and add an exclusion only for a near miss that keeps failing.
3. Re-run the full set.
4. Keep the version with the best score on the held-back 40%. A version that
   improves the working set while the held-back score drops is overfitted.

Stop after about five rounds, or when the held-back score stops improving. Then
write five new prompts the description has never been tuned on, as a final
check.

## Reporting

Report, for each case: the baseline failures, the with-skill result, and the
evidence. For trigger tests, report the pass counts for the working and
held-back sets. List what was not tested and why.
