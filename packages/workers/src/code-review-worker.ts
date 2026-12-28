import { join } from "node:path";
import { runCodeReviewFromConfig } from "@aguil/agents-code-review/config-runner";
import {
  applyCodeReviewPublishOverrides,
  parseCodeReviewSettings,
} from "@aguil/agents-code-review/workflow-settings";
import { agentsCodeReviewRunsRoot } from "@aguil/agents-core";
import type { AgentAdapter } from "@aguil/agents-execution";
import {
  countCodeReviewTriageItems,
  executeCodeReviewPublish,
} from "@aguil/agents-publish";
import type { WorkItem } from "@aguil/agents-tracker";
import type { WorkflowDefinition } from "@aguil/agents-workflow";
import { createDetachedPullRequestWorktree } from "./isolated-pr-worktree";

export async function runCodeReviewWorker(input: {
  readonly item: WorkItem;
  readonly workspacePath: string;
  readonly hostWorkspacePath: string;
  readonly adapter: AgentAdapter;
  readonly definition: WorkflowDefinition;
  readonly prompt: string;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly status: "succeeded" | "failed";
  readonly error?: string;
}> {
  const repo = input.item.metadata.repository;
  const prRaw = input.item.metadata.pull_number;
  const prNumber =
    prRaw !== undefined ? Number.parseInt(prRaw, 10) : Number.NaN;
  if (repo === undefined || !Number.isFinite(prNumber)) {
    return {
      status: "failed",
      error: "missing repository or pull_number metadata",
    };
  }

  if (input.signal?.aborted) {
    return { status: "failed", error: "aborted" };
  }

  const implEnv = process.env.AGENTS_CODE_REVIEW_IMPL?.trim();
  if (implEnv !== undefined && implEnv.length > 0) {
    return {
      status: "failed",
      error:
        "AGENTS_CODE_REVIEW_IMPL was removed; code-review always uses the config-declared harness.",
    };
  }

  const settings = parseCodeReviewSettings(input.definition.config);
  const publish = applyCodeReviewPublishOverrides(
    input.definition.publish,
    settings,
  );

  const scratchpadRoot = agentsCodeReviewRunsRoot(input.workspacePath);
  let reviewWorkspace = input.hostWorkspacePath;
  let cleanupWorktree: (() => Promise<void>) | undefined;
  if (settings.useWorktree) {
    try {
      const isolated = await createDetachedPullRequestWorktree({
        artifactAnchorWorkspacePath: input.hostWorkspacePath,
        pullNumber: prNumber,
      });
      reviewWorkspace = isolated.worktreePath;
      cleanupWorktree = isolated.cleanup;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        JSON.stringify({
          event: "code_review_worktree_failed",
          work_item_id: input.item.id,
          error: message,
        }),
      );
      return {
        status: "failed",
        error: `isolated worktree required but failed: ${message}`,
      };
    }
  }

  try {
    const runInputs = {
      workspacePath: reviewWorkspace,
      scratchpadRoot,
      reviewPrNumber: prNumber,
      agentsDir: process.env.AGENTS_CODE_REVIEW_AGENTS_DIR,
      adapter: input.adapter,
      metadata: {
        ...input.item.metadata,
        agentsd_prompt: input.prompt.slice(0, 200),
        work_item_id: input.item.id,
      },
    };
    const result = await runCodeReviewFromConfig(runInputs);

    const resultPath = join(scratchpadRoot, result.runId, "result.json");
    const reportPath = join(scratchpadRoot, result.runId, "report.md");
    // Stays undefined when the count fails, so the publish gate can tell that
    // apart from an empty queue.
    let triageItemCount: number | undefined;
    try {
      // The result is under the item workspace, which `workspace.root` usually
      // puts outside the host checkout, and triage only reads inside the root
      // it is given.
      triageItemCount = await countCodeReviewTriageItems({
        workspacePath: input.workspacePath,
        resultPath,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        JSON.stringify({
          event: "code_review_triage_failed",
          work_item_id: input.item.id,
          error: message,
        }),
      );
    }

    const publishResult = await executeCodeReviewPublish({
      publish,
      result,
      resultPath,
      workspacePath: input.hostWorkspacePath,
      triageItemCount,
      prNumber,
      repository: repo,
      reviewedHeadSha: result.metadata?.pr_reviewed_head_sha,
    });

    logPublishOutcome(input.item, publishResult.decision, {
      triage_item_count: triageItemCount ?? null,
      findings_count: result.findings.length,
      publish_executed: publishResult.executed,
      review_url: publishResult.reviewUrl,
      publish_error: publishResult.postError,
      result_path: resultPath,
      report_path: reportPath,
    });

    if (publish.codeReview.mode === "notify") {
      console.log(
        JSON.stringify({
          event: "code_review_artifacts_ready",
          work_item_id: input.item.id,
          identifier: input.item.identifier,
          result_path: resultPath,
          report_path: reportPath,
          findings_count: result.findings.length,
          triage_item_count: triageItemCount ?? null,
          operator_hint: publishResult.decision.operatorHint,
        }),
      );
    }

    if (result.status === "error") {
      return { status: "failed", error: "code review harness error" };
    }
    if (publishResult.executed && publishResult.postError !== undefined) {
      return {
        status: "failed",
        error: publishResult.postError,
      };
    }
    return { status: "succeeded" };
  } finally {
    if (cleanupWorktree !== undefined) {
      try {
        await cleanupWorktree();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(
          JSON.stringify({
            event: "code_review_worktree_cleanup_failed",
            work_item_id: input.item.id,
            error: message,
          }),
        );
      }
    }
  }
}

function logPublishOutcome(
  item: WorkItem,
  decision: {
    readonly shouldPublish: boolean;
    readonly mode: string;
    readonly skipReason?: string;
    readonly operatorHint?: string;
  },
  extra: Record<string, unknown>,
): void {
  console.log(
    JSON.stringify({
      event: "publish_decision",
      work_item_id: item.id,
      identifier: item.identifier,
      should_publish: decision.shouldPublish,
      mode: decision.mode,
      publish_skipped_reason: decision.skipReason,
      operator_hint: decision.operatorHint,
      ...extra,
    }),
  );
}
