/**
 * Runs one PR-feedback work item through the agentsd worker router. It is its
 * own process because Bun looks up `gh` and the agent CLI on the PATH a process
 * started with, so stubs cannot be put there from inside.
 *
 * argv: <host checkout> <item workspace>
 */
import { createWorkerRouter } from "@aguil/agents-workers";
import { loadWorkflowFile } from "@aguil/agents-workflow";

const [host = "", workspacePath = ""] = process.argv.slice(2);
const { definition, error } = await loadWorkflowFile(`${host}/WORKFLOW.md`);
if (definition === undefined) {
  throw new Error(error?.message ?? "missing definition");
}

const outcome = await createWorkerRouter({
  definition,
  hostWorkspacePath: host,
})({
  item: {
    id: "org/repo/pull/7/feedback",
    kind: "github_pr_feedback",
    identifier: "org/repo#7-feedback",
    title: "Feedback",
    state: "feedback_pending",
    metadata: { repository: "org/repo", pull_number: "7" },
  } as unknown as Parameters<ReturnType<typeof createWorkerRouter>>[0]["item"],
  workspacePath,
  attempt: 1,
  prompt: "",
});
console.log(JSON.stringify({ event: "worker_outcome", ...outcome }));
