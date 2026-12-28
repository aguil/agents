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
 * serves one unresolved review thread, and a stub `claude` "fixes" it with a
 * commit, so no test reaches GitHub or a model.
 */

let dir: string;
let host: string;
let itemWorkspace: string;
let feedbackDir: string;
let stubBin: string;
let fixLog: string;
let replyLog: string;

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
  const threadResolved = join(dir, "thread-resolved");
  for (const path of [host, itemWorkspace, stubBin]) {
    await mkdir(path, { recursive: true });
  }
  const threads = (nodes: readonly object[]) =>
    JSON.stringify({
      data: { repository: { pullRequest: { reviewThreads: { nodes } } } },
    });
  const comments = JSON.stringify({
    data: {
      nodes: [
        {
          id: "T1",
          comments: {
            nodes: [{ body: "Handle null.", author: { login: "reviewer" } }],
          },
        },
      ],
    },
  });
  await writeStub("gh", [
    'case "$*" in',
    "  *latestReviews*) echo '{}' ;;",
    `  *reviewThreads*) if [ -e '${threadResolved}' ]; then echo '${threads([])}'; else echo '${threads([{ id: "T1", isResolved: false, path: "a.ts", line: 2 }])}'; fi ;;`,
    '  "api graphql --input "*)',
    `    if grep -q addPullRequestReviewThreadReply "$4"; then cat "$4" >> '${replyLog}'; echo '{}'; else echo '${comments}'; fi ;;`,
    '  *) echo "unexpected gh call: $*" >&2; exit 1 ;;',
    "esac",
  ]);
  await writeStub("claude", [
    `pwd >> '${fixLog}'`,
    "git commit -q --allow-empty -m 'fix: handle null' -m 'thread-T1'",
    `touch '${threadResolved}'`,
  ]);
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
}) {
  await writeFile(
    join(host, "WORKFLOW.md"),
    [
      "---",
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
    triageError: find("pr_feedback_triage_failed")?.error,
    retriageError: find("pr_feedback_retriage_failed")?.error,
    fixRuns: await readFile(fixLog, "utf8").catch(() => ""),
    replies: await readFile(replyLog, "utf8").catch(() => ""),
  };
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
  const run = await runWorker({ adapter: "claude" });
  expect(run.triageError).toBeUndefined();
  expect(run.fixRuns.trim().split("\n")).toHaveLength(1);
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
  expect(run.fixRuns).toBe("");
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
  expect(run.fixRuns).toBe("");
  expect(run.collected?.triage_item_count).toBe(1);
  expect(run.collected?.publish_skipped_reason).toBe("triage_items_nonzero");
  expect(run.replies).toBe("");
});
