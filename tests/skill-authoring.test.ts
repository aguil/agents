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

/** Collapse Markdown line wrapping so phrases can be matched across lines. */
function flatten(markdown: string): string {
  return markdown.replace(/\s+/g, " ");
}

function frontmatter(markdown: string): Map<string, string> {
  const block = /^---\n([\s\S]*?)\n---\n/.exec(markdown);
  expect(block).not.toBeNull();
  const fields = new Map<string, string>();
  let key = "";
  for (const line of (block?.[1] ?? "").split("\n")) {
    const m = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (m !== null) {
      key = m[1];
      fields.set(key, m[2] === ">-" ? "" : m[2]);
    } else if (key.length > 0) {
      fields.set(key, `${fields.get(key) ?? ""} ${line.trim()}`.trim());
    }
  }
  return fields;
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

test("skill-authoring frontmatter is portable and within spec limits", async () => {
  const fields = frontmatter(await read("SKILL.md"));
  expect([...fields.keys()]).toEqual(["name", "description"]);
  const name = fields.get("name") ?? "";
  expect(name).toBe("skill-authoring");
  expect(name.length).toBeLessThanOrEqual(64);
  expect(name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  const description = fields.get("description") ?? "";
  expect(description.length).toBeGreaterThan(0);
  expect(description.length).toBeLessThanOrEqual(1024);
  // The description says when to use the skill, not the steps it runs.
  for (const step of ["baseline", "prune", "draft", "register"]) {
    expect(description.toLowerCase()).not.toContain(step);
  }
});

test("skill-authoring keeps vendor names out of SKILL.md and evals.md", async () => {
  const vendor =
    /claude|anthropic|openai|codex|cursor|grok|opencode|gemini|copilot|gpt-|sonnet|opus|haiku/i;
  for (const rel of ["SKILL.md", "references/evals.md"]) {
    expect(await read(rel)).not.toMatch(vendor);
  }
  const hosts = await read("references/hosts.md");
  for (const host of ["Claude Code", "Codex", "OpenCode"]) {
    expect(hosts).toContain(`### ${host}`);
  }
});

test("skill-authoring stays short and ends each step on a check", async () => {
  const skill = await read("SKILL.md");
  expect(skill.split("\n").length).toBeLessThan(200);
  const steps = skill.split(/^## \d+\. /m).slice(1);
  expect(steps.length).toBe(7);
  for (const step of steps) {
    expect(step).toContain("**Done when:**");
  }
});

test("skill-authoring requires a fresh-context run or an untested label", async () => {
  const skill = flatten(await read("SKILL.md"));
  expect(skill).toContain(
    "A fresh-context run is a session that has not seen this conversation",
  );
  expect(skill).toContain("Running the task yourself does not count");
  expect(skill).toContain(
    "or no fresh-context run is available, continue but mark the skill **untested**",
  );
  expect(flatten(await read("references/evals.md"))).toContain(
    "If no fresh-context run is possible, say so in your report and label the skill untested.",
  );
});

test("skill-authoring trigger tests use near misses, repeats and a hold-out", async () => {
  const evals = flatten(await read("references/evals.md"));
  expect(evals).toContain("Write about 20 realistic prompts");
  expect(evals).toContain("every one of those should be a near miss");
  expect(evals).toContain("Run every prompt three times");
  expect(evals).toContain("Hold back about 40% of the prompts");
});

test("every host in hosts.md names a source and the date it was read", async () => {
  const hosts = await read("references/hosts.md");
  const sections = hosts.split(/^### /m).slice(1);
  expect(sections.length).toBeGreaterThanOrEqual(6);
  for (const section of sections) {
    expect(section).toMatch(/https:\/\//);
    expect(flatten(section)).toMatch(/read \d{4}-\d{2}-\d{2}/);
  }
});

test("skill-authoring is registered and its sources are credited", async () => {
  const manifest = JSON.parse(
    await readFile(join(REPO_ROOT, "skills/skills.json"), "utf8"),
  ) as {
    skills: { id: string; path: string; minAgentsVersion: string }[];
  };
  const entry = manifest.skills.find((s) => s.id === "skill-authoring");
  expect(entry?.path).toBe("skill-authoring/SKILL.md");
  expect(entry?.minAgentsVersion).toBe("0.0.0");
  const readme = await readFile(join(REPO_ROOT, "skills/README.md"), "utf8");
  expect(readme).toContain("(skill-authoring/SKILL.md)");
  for (const source of [
    "github.com/agentskills/agentskills",
    "github.com/openai/codex",
    "github.com/obra/superpowers",
    "github.com/anthropics/skills",
    "github.com/getsentry/skills",
    "github.com/mattpocock/skills",
  ]) {
    expect(readme).toContain(source);
  }
  for (const license of ["CC-BY-4.0", "Apache-2.0", "MIT"]) {
    expect(readme).toContain(license);
  }
});

test("skill-authoring ships no eval cases or results", async () => {
  const files = [
    ...new Bun.Glob("**/*").scanSync({ cwd: SKILL_DIR, dot: true }),
  ].sort();
  expect(files).toEqual(["SKILL.md", ...REFERENCES]);
});
