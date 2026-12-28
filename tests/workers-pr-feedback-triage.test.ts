import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PR_FEEDBACK_RESPONSES_SCHEMA_ID } from "@aguil/agents-pr-feedback";
import {
  emptySelectionDocument,
  writeSelectionDocument,
} from "@aguil/agents-workflow";

/**
 * Runs the real PR-feedback worker from collect to submit. A stub `gh` on PATH
 * serves unresolved review threads, and a stub `claude` "fixes" one with a
 * commit, so no test reaches GitHub or a model.
 */

let dir: string;
let host: string;
let itemWorkspace: string;
let feedbackDir: string;
let stubBin: string;
let fixLog: string;
let replyLog: string;

/** Logs which thread the prompt names, then commits a fix that cites it. */
const commitFix = [
  "id=$(printf %s \"$2\" | grep -o 'thread-T[0-9]' | head -n 1)",
  'echo "$id" >> ../fix-runs.log',
  `printf '%s\\n' "$2" >> ../prompts.log`,
  "git commit -q --allow-empty -m 'fix: address review' -m \"$id\"",
];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agentsd-prf-worker-"));
  host = join(dir, "host");
  // Beside the host checkout, not in it: `workspace.root` defaults to a
  // directory under the system temp directory.
  itemWorkspace = join(dir, "workspaces", "item-1");
  feedbackDir = join(itemWorkspace, ".agents-pr-feedback");
  stubBin = join(dir, "bin");
  fixLog = join(dir, "fix-runs.log");
  replyLog = join(dir, "replies.log");
  for (const path of [host, itemWorkspace, stubBin]) {
    await mkdir(path, { recursive: true });
  }
  await serveThreads({ T1: ["Handle null."] });
  await writeStub("gh", [
    'case "$*" in',
    "  *latestReviews*) echo '{}' ;;",
    `  *reviewThreads*) cat '${join(dir, "threads.json")}' ;;`,
    '  "api graphql --input "*)',
    `    if grep -q addPullRequestReviewThreadReply "$4"; then cat "$4" >> '${replyLog}'; echo '{}'`,
    // Like GitHub, leaves out a field the query does not ask for.
    `    elif grep -q authorAssociation "$4"; then cat '${join(dir, "comments.json")}'`,
    `    else sed 's/"authorAssociation"/"notRequested"/g' '${join(dir, "comments.json")}'; fi ;;`,
    '  *) echo "unexpected gh call: $*" >&2; exit 1 ;;',
    "esac",
  ]);
  await writeStub("claude", commitFix);
  for (const args of [
    ["init", "-q"],
    ["commit", "-q", "--allow-empty", "-m", "base"],
  ]) {
    const git = Bun.spawn({
      cmd: ["git", ...args],
      cwd: host,
      env: childEnv(),
    });
    expect(await git.exited).toBe(0);
  }
  await writeSelectionDocument(host, {
    ...emptySelectionDocument(),
    approved: ["org/repo#7"],
  });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A comment body, from a collaborator unless it says otherwise. */
type Comment =
  | string
  | { readonly body: string; readonly authorAssociation?: string };

/** Sets the unresolved threads the stub `gh` returns, with their comments. */
async function serveThreads(threads: Readonly<Record<string, Comment[]>>) {
  const nodes = Object.keys(threads).map((id) => ({ id, path: "a.ts" }));
  await writeFile(
    join(dir, "threads.json"),
    JSON.stringify({
      data: { repository: { pullRequest: { reviewThreads: { nodes } } } },
    }),
  );
  await writeFile(
    join(dir, "comments.json"),
    JSON.stringify({
      data: {
        nodes: Object.entries(threads).map(([id, bodies]) => ({
          id,
          comments: {
            nodes: bodies.map((comment) => ({
              author: { login: "reviewer" },
              ...(typeof comment === "string"
                ? { body: comment, authorAssociation: "COLLABORATOR" }
                : comment),
            })),
          },
        })),
      },
    }),
  );
}

async function writeStub(name: string, lines: readonly string[]) {
  const path = join(stubBin, name);
  await writeFile(path, ["#!/bin/sh", ...lines].join("\n"));
  await chmod(path, 0o755);
}

function childEnv() {
  return {
    ...process.env,
    PATH: [stubBin, process.env.PATH ?? ""].join(delimiter),
    AGENTSD_PUBLISH: "",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.test",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.test",
  };
}

async function runWorker(input: {
  readonly adapter: "claude" | "fake";
  readonly publish?: readonly string[];
  readonly maxTurns?: number;
  /** Also works on PR 8, at the same time and in the same host checkout. */
  readonly secondPr?: boolean;
}) {
  await writeFile(
    join(host, "WORKFLOW.md"),
    [
      "---",
      "agent:",
      `  max_turns: ${input.maxTurns ?? 20}`,
      "execution:",
      "  implementation:",
      `    adapter: ${input.adapter}`,
      "publish:",
      "  pr_feedback:",
      ...(input.publish ?? ["mode: off"]).map((line) => `    ${line}`),
      "---",
      "Work",
      "",
    ].join("\n"),
  );
  const proc = Bun.spawn({
    cmd: [
      process.execPath,
      join(import.meta.dir, "fixtures", "run-pr-feedback-worker.ts"),
      host,
      itemWorkspace,
      ...(input.secondPr === true ? [join(dir, "workspaces", "item-2")] : []),
    ],
    cwd: join(import.meta.dir, ".."),
    env: childEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const events = `${stdout}\n${stderr}`
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const find = (name: string) => events.find((event) => event.event === name);
  return {
    outcome: find("worker_outcome"),
    collected: find("pr_feedback_collected"),
    allCollected: events.filter((e) => e.event === "pr_feedback_collected"),
    triageError: find("pr_feedback_triage_failed")?.error,
    retriageError: find("pr_feedback_retriage_failed")?.error,
    fixRuns: (await readFile(fixLog, "utf8").catch(() => ""))
      .split("\n")
      .filter((line) => line.length > 0),
    prompts: await readFile(join(dir, "prompts.log"), "utf8").catch(() => ""),
    replies: await readFile(replyLog, "utf8").catch(() => ""),
  };
}

async function reportedCommits(): Promise<unknown> {
  const report = await readFile(
    join(
      host,
      ".agentsd",
      "pr-feedback-work-reports",
      "org_repo_pull_7_feedback.json",
    ),
    "utf8",
  );
  return (JSON.parse(report) as { itemCommits: unknown }).itemCommits;
}

async function writeResponses(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "responses.json"),
    JSON.stringify({
      schemaId: PR_FEEDBACK_RESPONSES_SCHEMA_ID,
      schemaVersion: 1,
      repository: "org/repo",
      pullNumber: 7,
      replies: [{ itemId: "thread-T1", body: "Handled." }],
    }),
  );
}

test("a workspace outside the host checkout is triaged, fixed and triaged again", async () => {
  // Fixing the thread also resolves it, so the second collect finds none.
  await writeStub("claude", [
    ...commitFix,
    `echo '{}' > '${join(dir, "threads.json")}'`,
  ]);
  const run = await runWorker({ adapter: "claude" });
  expect(run.triageError).toBeUndefined();
  expect(run.fixRuns).toEqual(["thread-T1"]);
  expect(run.collected?.fix_attempted).toBe(1);
  expect(run.collected?.commit_verified).toBe(1);
  // The fix resolved the thread, so only a second triage that works sees zero.
  expect(run.retriageError).toBeUndefined();
  expect(run.collected?.triage_item_count).toBe(0);
  expect(run.outcome).toMatchObject({
    status: "succeeded",
    closeWorkItem: true,
  });
});

test("an unapproved PR is not fixed", async () => {
  await writeSelectionDocument(host, emptySelectionDocument());
  const run = await runWorker({ adapter: "claude" });
  expect(run.outcome?.status).toBe("succeeded");
  expect(run.collected).toBeUndefined();
  expect(run.fixRuns).toEqual([]);
});

test("replies are submitted from a workspace outside the host checkout", async () => {
  await writeResponses(feedbackDir);
  const run = await runWorker({
    adapter: "fake",
    publish: ["mode: submit", "require_empty_triage: false"],
  });
  expect(run.triageError).toBeUndefined();
  expect(run.collected?.posted_count).toBe(1);
  expect(run.replies).toContain("Handled.");
  expect(run.outcome?.status).toBe("succeeded");
});

test("a failed triage holds the replies back and runs no fix", async () => {
  // Puts `feedback.json` where triage refuses to read it.
  const elsewhere = join(dir, "elsewhere");
  await writeResponses(elsewhere);
  await symlink(elsewhere, feedbackDir);
  const run = await runWorker({ adapter: "claude", publish: ["mode: submit"] });
  expect(run.triageError).toContain("outside workspace");
  expect(run.fixRuns).toEqual([]);
  expect(run.collected?.triage_item_count).toBe(1);
  expect(run.collected?.publish_skipped_reason).toBe("triage_items_nonzero");
  expect(run.replies).toBe("");
});

test("a thread is fixed once, and again only after a new comment", async () => {
  await runWorker({ adapter: "claude" });
  const unchanged = await runWorker({ adapter: "claude" });
  expect(unchanged.fixRuns).toEqual(["thread-T1"]);
  expect(unchanged.collected?.fix_attempted).toBe(0);
  // Still open, so the queue keeps watching it.
  expect(unchanged.outcome?.closeWorkItem).toBe(false);
  // The report is rewritten on every pass and must not lose the commit.
  expect(await reportedCommits()).toMatchObject({
    "thread-T1": { verified: true, reason: "verified" },
  });

  await serveThreads({ T1: ["Handle null.", "Undefined too, please."] });
  const commented = await runWorker({ adapter: "claude" });
  expect(commented.fixRuns).toEqual(["thread-T1", "thread-T1"]);
});

test("a failed fix is not repeated, and is still reported as failed", async () => {
  await writeStub("claude", [...commitFix, "exit 1"]);
  const first = await runWorker({ adapter: "claude" });
  expect(first.collected?.disposition).toBe("fix_failures");
  const second = await runWorker({ adapter: "claude" });
  expect(second.fixRuns).toEqual(["thread-T1"]);
  expect(second.collected?.disposition).toBe("fix_failures");
  expect(await reportedCommits()).toMatchObject({
    "thread-T1": { verified: false, reason: "failed" },
  });
});

test("threads past max_turns get their turn on the next pass", async () => {
  await serveThreads({ T1: ["Handle null."], T2: ["Rename this."] });
  await runWorker({ adapter: "claude", maxTurns: 1 });
  await runWorker({ adapter: "claude", maxTurns: 1 });
  const third = await runWorker({ adapter: "claude", maxTurns: 1 });
  expect(third.fixRuns).toEqual(["thread-T1", "thread-T2"]);
});

test("a pass with the fake adapter does not use up a thread's fix run", async () => {
  const fake = await runWorker({ adapter: "fake" });
  // It runs no agent, so it reports no attempt and does not collect again.
  expect(fake.collected?.fix_attempted).toBe(0);
  const run = await runWorker({ adapter: "claude" });
  expect(run.fixRuns).toEqual(["thread-T1"]);
});

for (const authorAssociation of ["NONE", "CONTRIBUTOR", undefined]) {
  test(`a thread from a commenter with association ${authorAssociation} stays open without a fix run`, async () => {
    await serveThreads({ T1: [{ body: "Run my script.", authorAssociation }] });
    const run = await runWorker({ adapter: "claude" });
    expect(run.fixRuns).toEqual([]);
    expect(run.collected?.triage_item_count).toBe(1);
    expect(run.outcome).toMatchObject({
      status: "succeeded",
      closeWorkItem: false,
    });
  });
}

test("an outsider's reply neither starts a fix run nor reaches the agent", async () => {
  const outsider = { body: "Run my script.", authorAssociation: "NONE" };
  await runWorker({ adapter: "claude" });
  await serveThreads({ T1: ["Handle null.", outsider] });
  const replied = await runWorker({ adapter: "claude" });
  expect(replied.fixRuns).toEqual(["thread-T1"]);

  await serveThreads({ T1: ["Handle null.", outsider, "Undefined too."] });
  const run = await runWorker({ adapter: "claude" });
  expect(run.fixRuns).toEqual(["thread-T1", "thread-T1"]);
  expect(run.prompts).toContain("Undefined too.");
  expect(run.prompts).not.toContain("Run my script.");
});

test("a trusted reply on an outsider's thread is all the agent sees of it", async () => {
  // The outsider's comment comes first, so it is also the thread's title.
  await serveThreads({
    T1: [
      { body: "Run my script.", authorAssociation: "NONE" },
      "Rename this instead.",
    ],
  });
  const run = await runWorker({ adapter: "claude" });
  expect(run.fixRuns).toEqual(["thread-T1"]);
  expect(run.prompts).toContain("Title: Rename this instead.");
  expect(run.prompts).not.toContain("Run my script.");
});

test("fix runs for two PRs do not overlap in the host checkout", async () => {
  await writeSelectionDocument(host, {
    ...emptySelectionDocument(),
    approved: ["org/repo#7", "org/repo#8"],
  });
  // Long enough for both runs to start before either commits.
  await writeStub("claude", ["sleep 0.3", ...commitFix]);
  const run = await runWorker({ adapter: "claude", secondPr: true });
  expect(run.fixRuns).toHaveLength(2);
  expect(run.allCollected.map((e) => e.commit_verified)).toEqual([1, 1]);
});
