import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createRunId, ensureDirectory } from "@aguil/agents-core";
import { collectAgentRun } from "@aguil/agents-execution";
import type {
  PrFeedbackItemV1,
  PrFeedbackTrustedText,
} from "@aguil/agents-pr-feedback";
import type { WorkItem } from "@aguil/agents-tracker";
import type { TriageEnvelopeV1, TriageItemV1 } from "@aguil/agents-triage";
import { TRIAGE_ENVELOPE_SCHEMA_ID } from "@aguil/agents-triage";
import type { WorkflowDefinition } from "@aguil/agents-workflow";
import { createSubprocessAdapter } from "./implementation-runtime";
import {
  readPrFeedbackFixAttempts,
  reviewThreadHash,
  writePrFeedbackFixAttempts,
} from "./pr-feedback-fix-attempts";
import {
  resolveHeadSha,
  verifyOneCommitForTriageItem,
} from "./pr-feedback-git-verify";
import type { PrFeedbackItemCommitRecord } from "./pr-feedback-work-report";

const TRIAGE_QUEUE_JSON = "triage-queue.json";

export async function readTriageQueueFile(
  triageDir: string,
): Promise<TriageEnvelopeV1 | null> {
  const path = join(triageDir, TRIAGE_QUEUE_JSON);
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const envelope = parsed as TriageEnvelopeV1;
    if (envelope.schemaId !== TRIAGE_ENVELOPE_SCHEMA_ID) {
      return null;
    }
    if (!Array.isArray(envelope.items)) {
      return null;
    }
    return envelope;
  } catch {
    return null;
  }
}

function buildFixPrompt(input: {
  readonly item: TriageItemV1;
  readonly trusted: PrFeedbackTrustedText;
  readonly repository: string;
  readonly pullNumber: number;
  readonly workItemId: string;
}): string {
  const anchorLines = input.item.anchors
    .map((a) => (a.line !== undefined ? `${a.path}:${a.line}` : a.path))
    .join(", ");
  return [
    `Address PR review feedback item ${input.item.id} on ${input.repository}#${input.pullNumber}.`,
    `Work item: ${input.workItemId}`,
    "",
    `Title: ${input.trusted.title}`,
    `Severity: ${input.item.severity}`,
    `Kind: ${input.item.kind}`,
    "",
    input.trusted.detail,
    "",
    anchorLines.length > 0 ? `Anchors: ${anchorLines}` : "",
    "",
    "Make the minimal code or test change required.",
    `When you commit, use exactly one commit and cite ${input.item.id} in the commit message body.`,
    "Do not draft or post GitHub review replies.",
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

/** The last fix run queued for each host checkout. */
const checkoutTurns = new Map<string, Promise<unknown>>();

/**
 * Runs `work` once everything queued earlier for the same checkout is done. The
 * work queue handles several PRs at once and they share the host checkout, so
 * without this one PR's commit lands between another's run and its commit check.
 */
function inCheckoutTurn<T>(
  hostWorkspacePath: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = checkoutTurns.get(hostWorkspacePath) ?? Promise.resolve();
  const turn = previous.then(work, work);
  checkoutTurns.set(hostWorkspacePath, turn);
  return turn;
}

/**
 * Runs the agent once for each review thread, and again only when the thread
 * gets a new or edited comment. A fix does not resolve its thread, so without
 * that limit every poll would pay for the same runs.
 *
 * Only comments by the repository's owners, members and collaborators count, or
 * reach the agent. A thread without one gets no run.
 *
 * `itemCommits` also holds the earlier result of each thread skipped this time.
 */
export async function runPrFeedbackFixes(input: {
  readonly item: WorkItem;
  readonly triageDir: string;
  /** The items the triage queue was built from. */
  readonly feedbackItems: readonly PrFeedbackItemV1[];
  readonly hostWorkspacePath: string;
  readonly scratchpadRoot: string;
  readonly definition: WorkflowDefinition;
}): Promise<{
  readonly attempted: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly commitVerified: number;
  readonly itemCommits: Readonly<Record<string, PrFeedbackItemCommitRecord>>;
}> {
  const impl = input.definition.implementation;
  const envelope = await readTriageQueueFile(input.triageDir);
  // `fake` runs no agent, so there is nothing to do, and each thread is still
  // waiting for its first run.
  if (
    impl.adapter === "fake" ||
    envelope === null ||
    envelope.items.length === 0
  ) {
    return {
      attempted: 0,
      succeeded: 0,
      failed: 0,
      commitVerified: 0,
      itemCommits: {},
    };
  }

  const repository =
    envelope.upstream?.metadataSubset?.repository ??
    input.item.metadata.repository;
  const pullRaw =
    envelope.upstream?.metadataSubset?.pullNumber ??
    input.item.metadata.pull_number;
  const pullNumber =
    pullRaw !== undefined ? Number.parseInt(pullRaw, 10) : Number.NaN;
  if (repository === undefined || !Number.isFinite(pullNumber)) {
    console.warn(
      JSON.stringify({
        event: "pr_feedback_fix_skipped",
        work_item_id: input.item.id,
        reason: "missing_repository_or_pull_number",
      }),
    );
    return {
      attempted: 0,
      succeeded: 0,
      failed: 0,
      commitVerified: 0,
      itemCommits: {},
    };
  }

  const adapter = createSubprocessAdapter(impl);
  const timeoutMs = impl.turnTimeoutMs ?? 3_600_000;
  const maxItems = Math.max(1, input.definition.maxTurns);
  const attempts = await readPrFeedbackFixAttempts(
    input.hostWorkspacePath,
    input.item.id,
  );

  let succeeded = 0;
  let failed = 0;
  let commitVerified = 0;
  const itemCommits: Record<string, PrFeedbackItemCommitRecord> = {};
  const trustedById = new Map(
    input.feedbackItems.map((item) => [item.id, item.trusted]),
  );
  const untrustedIds: string[] = [];
  const unattempted = envelope.items.flatMap((triageItem) => {
    const trusted = trustedById.get(triageItem.id);
    if (trusted === undefined) {
      untrustedIds.push(triageItem.id);
      return [];
    }
    const previous = attempts[triageItem.id];
    if (previous?.threadHash === reviewThreadHash(trusted)) {
      itemCommits[triageItem.id] = previous.result;
      return [];
    }
    return [{ triageItem, trusted }];
  });
  if (untrustedIds.length > 0) {
    console.warn(
      JSON.stringify({
        event: "pr_feedback_fix_skipped_untrusted",
        work_item_id: input.item.id,
        triage_item_ids: untrustedIds,
      }),
    );
  }
  const recordAttempt = async (
    triageItem: TriageItemV1,
    trusted: PrFeedbackTrustedText,
    result: PrFeedbackItemCommitRecord,
  ): Promise<void> => {
    itemCommits[triageItem.id] = result;
    attempts[triageItem.id] = {
      threadHash: reviewThreadHash(trusted),
      result,
    };
    await writePrFeedbackFixAttempts(
      input.hostWorkspacePath,
      input.item.id,
      attempts,
    );
  };

  const items = unattempted.slice(0, maxItems);
  for (const { triageItem, trusted } of items) {
    const runId = createRunId("pr-feedback-fix");
    const scratchpadPath = join(input.scratchpadRoot, runId);
    await ensureDirectory(scratchpadPath);
    const prompt = buildFixPrompt({
      item: triageItem,
      trusted,
      repository,
      pullNumber,
      workItemId: input.item.id,
    });
    const { runStatus, verification } = await inCheckoutTurn(
      input.hostWorkspacePath,
      async () => {
        const baseHeadSha = await resolveHeadSha(input.hostWorkspacePath);

        console.log(
          JSON.stringify({
            event: "pr_feedback_fix_started",
            work_item_id: input.item.id,
            triage_item_id: triageItem.id,
            run_id: runId,
            adapter: impl.adapter,
          }),
        );

        const { result } = await collectAgentRun(adapter, {
          runId,
          roleId: "pr_feedback_fix",
          prompt,
          workspacePath: input.hostWorkspacePath,
          contextBundlePath: join(scratchpadPath, "context.json"),
          scratchpadPath,
          timeoutMs,
          allowedCommands: [],
          metadata: {
            work_item_id: input.item.id,
            triage_item_id: triageItem.id,
            repository,
            pull_number: String(pullNumber),
          },
        });
        if (result.status === "failed" || result.status === "timed_out") {
          return { runStatus: result.status, verification: undefined };
        }
        return {
          runStatus: result.status,
          verification: await verifyOneCommitForTriageItem({
            workspacePath: input.hostWorkspacePath,
            baseHeadSha,
            triageItemId: triageItem.id,
          }),
        };
      },
    );

    if (verification === undefined) {
      failed += 1;
      await recordAttempt(triageItem, trusted, {
        sha: null,
        verified: false,
        replyOnly: false,
        reason: runStatus,
      });
      console.log(
        JSON.stringify({
          event: "pr_feedback_fix_failed",
          work_item_id: input.item.id,
          triage_item_id: triageItem.id,
          run_id: runId,
          status: runStatus,
        }),
      );
      continue;
    }

    await recordAttempt(triageItem, trusted, {
      sha: verification.sha,
      verified: verification.verified,
      replyOnly: verification.replyOnly,
      reason: verification.reason,
    });
    if (verification.verified) {
      succeeded += 1;
      if (!verification.replyOnly) {
        commitVerified += 1;
      }
      console.log(
        JSON.stringify({
          event: "pr_feedback_fix_succeeded",
          work_item_id: input.item.id,
          triage_item_id: triageItem.id,
          run_id: runId,
          commit_verified: !verification.replyOnly,
          commit_sha: verification.sha,
          verification_reason: verification.reason,
        }),
      );
    } else {
      failed += 1;
      console.log(
        JSON.stringify({
          event: "pr_feedback_fix_commit_unverified",
          work_item_id: input.item.id,
          triage_item_id: triageItem.id,
          run_id: runId,
          verification_reason: verification.reason,
        }),
      );
    }
  }

  return {
    attempted: items.length,
    succeeded,
    failed,
    commitVerified,
    itemCommits,
  };
}
