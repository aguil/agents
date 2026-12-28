/**
 * Runs one code-review work item through the agentsd worker router, with a
 * scripted reviewer. It is its own process because Bun looks up `gh` on the
 * PATH a process started with, so a stub cannot be put there from inside.
 *
 * argv: <host checkout> <item workspace> <findings JSON>
 */
import { createAgentEvent, type Finding } from "@aguil/agents-core";
import { createWorkerRouter } from "@aguil/agents-workers";
import { loadWorkflowFile } from "@aguil/agents-workflow";

const [host = "", workspacePath = "", findings = "[]"] = process.argv.slice(2);
const { definition, error } = await loadWorkflowFile(`${host}/WORKFLOW.md`);
if (definition === undefined) {
  throw new Error(error?.message ?? "missing definition");
}

const outcome = await createWorkerRouter({
  definition,
  hostWorkspacePath: host,
  adapter: {
    name: "scripted",
    capabilities: () => ({
      streaming: false,
      structuredOutput: true,
      readOnlyMode: true,
      mcp: false,
      cancellation: false,
    }),
    async *run({ runId, roleId }) {
      for (const data of JSON.parse(findings) as readonly Finding[]) {
        yield createAgentEvent({ runId, roleId, type: "finding", data });
      }
    },
  },
})({
  item: {
    id: "item-1",
    kind: "github_pr_review",
    identifier: "org/repo#7",
    title: "Review",
    state: "open",
    metadata: { repository: "org/repo", pull_number: "7" },
  } as unknown as Parameters<ReturnType<typeof createWorkerRouter>>[0]["item"],
  workspacePath,
  attempt: 1,
  prompt: "review it",
});
console.log(JSON.stringify({ event: "worker_outcome", ...outcome }));
