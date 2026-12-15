import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const SKILL_DIR = join(REPO_ROOT, "skills/skill-authoring");
const REFERENCES = ["references/evals.md", "references/hosts.md"];

async function read(rel: string): Promise<string> {
  return await readFile(join(SKILL_DIR, rel), "utf8");
}

test("agents skills install skill-authoring installs SKILL.md and both references", async () => {
  const home = await mkdtemp(join(tmpdir(), "agents-skill-authoring-home-"));
  try {
    const proc = Bun.spawn(
      [
        process.execPath,
        join(REPO_ROOT, "packages/cli/src/index.ts"),
        "skills",
        "install",
        "skill-authoring",
      ],
      {
        env: { ...process.env, HOME: home, USERPROFILE: home },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await proc.exited).toBe(0);
    for (const rel of ["SKILL.md", ...REFERENCES]) {
      const installed = join(home, ".agents/skills/skill-authoring", rel);
      expect(existsSync(installed)).toBe(true);
      expect(await readFile(installed, "utf8")).toBe(await read(rel));
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
