/**
 * Runs PR-feedback work items through the agentsd worker router, all at once:
 * PR 7 for the first item workspace, PR 8 for the second. It is its own process because Bun looks up `gh` and the agent CLI on the PATH a process
 * started with, so stubs cannot be put there from inside.
 *
 * argv: <host checkout> <item workspace>...
 */
import { createWorkerRouter } from "@aguil/agents-workers";
import { loadWorkflowFile } from "@aguil/agents-workflow";

const [host = "", ...workspacePaths] = process.argv.slice(2);
const { definition, error } = await loadWorkflowFile(`${host}/WORKFLOW.md`);
if (definition === undefined) {
  throw new Error(error?.message ?? "missing definition");
}

const work = createWorkerRouter({ definition, hostWorkspacePath: host });
await Promise.all(
  workspacePaths.map(async (workspacePath, index) => {
    const pullNumber = String(7 + index);
    const outcome = await work({
      item: {
        id: `org/repo/pull/${pullNumber}/feedback`,
        kind: "github_pr_feedback",
        identifier: `org/repo#${pullNumber}-feedback`,
        title: "Feedback",
        state: "feedback_pending",
        metadata: { repository: "org/repo", pull_number: pullNumber },
      } as unknown as Parameters<typeof work>[0]["item"],
      workspacePath,
      attempt: 1,
      prompt: "",
    });
    console.log(JSON.stringify({ event: "worker_outcome", ...outcome }));
  }),
);
