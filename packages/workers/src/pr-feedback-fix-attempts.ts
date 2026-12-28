import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PrFeedbackTrustedText } from "@aguil/agents-pr-feedback";
import type { PrFeedbackItemCommitRecord } from "./pr-feedback-work-report";

const PR_FEEDBACK_FIX_ATTEMPTS_SCHEMA_ID = "pr-feedback-fix-attempts/v1";

/** The last fix run for one review thread, whatever its outcome. */
export interface PrFeedbackFixAttempt {
  /** Hash of the thread's trusted comments, so that a new one shows. */
  readonly threadHash: string;
  readonly result: PrFeedbackItemCommitRecord;
}

/** Keyed by triage item id. */
export type PrFeedbackFixAttempts = Record<string, PrFeedbackFixAttempt>;

/**
 * Hashes the comments alone. Anchors and severity change without anyone
 * replying, for example when a push moves the commented line.
 */
export function reviewThreadHash(trusted: PrFeedbackTrustedText): string {
  return createHash("sha256").update(trusted.detail).digest("hex");
}

/**
 * Kept in the host checkout with the rest of the PR-feedback state. The item
 * workspace is under the system temp directory by default, and losing this file
 * means paying for every fix run again.
 */
function fixAttemptsPath(hostWorkspacePath: string, workItemId: string) {
  return join(
    hostWorkspacePath,
    ".agentsd",
    "pr-feedback-fix-attempts",
    `${workItemId.replace(/\//g, "_")}.json`,
  );
}

export async function readPrFeedbackFixAttempts(
  hostWorkspacePath: string,
  workItemId: string,
): Promise<PrFeedbackFixAttempts> {
  try {
    const raw = await readFile(
      fixAttemptsPath(hostWorkspacePath, workItemId),
      "utf8",
    );
    const parsed = JSON.parse(raw) as {
      readonly schemaId?: unknown;
      readonly attempts?: PrFeedbackFixAttempts;
    } | null;
    return parsed?.schemaId === PR_FEEDBACK_FIX_ATTEMPTS_SCHEMA_ID
      ? { ...parsed.attempts }
      : {};
  } catch {
    return {};
  }
}

export async function writePrFeedbackFixAttempts(
  hostWorkspacePath: string,
  workItemId: string,
  attempts: PrFeedbackFixAttempts,
): Promise<void> {
  const path = fixAttemptsPath(hostWorkspacePath, workItemId);
  await mkdir(dirname(path), { recursive: true });
  const document = { schemaId: PR_FEEDBACK_FIX_ATTEMPTS_SCHEMA_ID, attempts };
  await writeFile(path, `${JSON.stringify(document, null, 2)}\n`, "utf8");
}
