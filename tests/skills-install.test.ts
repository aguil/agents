import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  INSTALL_LIST_NAME,
  installSkill,
} from "../packages/cli/src/skills-install";

const REPO_ROOT = join(import.meta.dir, "..");
const SKILL = {
  id: "fixture",
  path: "fixture/SKILL.md",
  summary: "Fixture skill",
  minAgentsVersion: "0.0.0",
};

let root: string;
let sourceRoot: string;
let destRoot: string;
let destDir: string;
let lines: string[];

async function put(path: string, body: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, body, "utf8");
}

async function install(dryRun = false): Promise<number> {
  return await installSkill({
    skill: SKILL,
    sourceRoot,
    destRoot,
    dryRun,
    log: (line) => lines.push(line),
    error: (line) => lines.push(`ERR ${line}`),
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agents-skills-install-"));
  sourceRoot = join(root, "src");
  destRoot = join(root, "dest");
  destDir = join(destRoot, "fixture");
  lines = [];
  await put(join(sourceRoot, "fixture/SKILL.md"), "# Fixture\n");
  await put(join(sourceRoot, "fixture/references/x.md"), "reference\n");
  await put(join(sourceRoot, "fixture/scripts/run.sh"), "#!/bin/sh\n");
  await chmod(join(sourceRoot, "fixture/scripts/run.sh"), 0o755);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("installs nested files, keeps executable bits and writes the file list", async () => {
  expect(await install()).toBe(0);
  expect(await readFile(join(destDir, "references/x.md"), "utf8")).toBe(
    "reference\n",
  );
  if (process.platform !== "win32") {
    expect((await stat(join(destDir, "scripts/run.sh"))).mode & 0o111).not.toBe(
      0,
    );
  }
  const list = JSON.parse(
    await readFile(join(destDir, INSTALL_LIST_NAME), "utf8"),
  ) as { files: string[] };
  expect(list.files).toEqual(["SKILL.md", "references/x.md", "scripts/run.sh"]);
});

test("reinstall removes a file the new version no longer ships", async () => {
  expect(await install()).toBe(0);
  await rm(join(sourceRoot, "fixture/references"), { recursive: true });
  expect(await install()).toBe(0);
  expect(existsSync(join(destDir, "references/x.md"))).toBe(false);
  expect(existsSync(join(destDir, "references"))).toBe(false);
  expect(lines).toContain("  remove  references/x.md");
});

test("reinstall replaces a shipped file that became a directory", async () => {
  await rm(join(sourceRoot, "fixture/references"), { recursive: true });
  await put(join(sourceRoot, "fixture/references"), "was a file\n");
  expect(await install()).toBe(0);
  await rm(join(sourceRoot, "fixture/references"));
  await put(join(sourceRoot, "fixture/references/x.md"), "reference\n");
  expect(await install()).toBe(0);
  expect(await readFile(join(destDir, "references/x.md"), "utf8")).toBe(
    "reference\n",
  );
});

test("an unlisted file blocking a shipped path fails that skill without throwing", async () => {
  await put(join(destDir, "references"), "mine\n");
  expect(await install()).toBe(1);
  expect(await readFile(join(destDir, "references"), "utf8")).toBe("mine\n");
  expect(lines.some((l) => l.startsWith("ERR Failed to install fixture"))).toBe(
    true,
  );
});

test("reinstall keeps a file the user added", async () => {
  expect(await install()).toBe(0);
  await put(join(destDir, "notes.md"), "mine\n");
  await put(join(destDir, "references/local.md"), "mine too\n");
  await rm(join(sourceRoot, "fixture/references"), { recursive: true });
  expect(await install()).toBe(0);
  expect(await readFile(join(destDir, "notes.md"), "utf8")).toBe("mine\n");
  expect(await readFile(join(destDir, "references/local.md"), "utf8")).toBe(
    "mine too\n",
  );
});

test("first install over an old copy overwrites shipped files and deletes nothing", async () => {
  await put(join(destDir, "SKILL.md"), "old\n");
  await put(join(destDir, "old-extra.md"), "old\n");
  expect(await install()).toBe(0);
  expect(await readFile(join(destDir, "SKILL.md"), "utf8")).toBe("# Fixture\n");
  expect(existsSync(join(destDir, "old-extra.md"))).toBe(true);
});

test("a file list entry outside the skill directory deletes nothing", async () => {
  const outside = join(destRoot, "outside.txt");
  const absolute = join(root, "absolute.txt");
  await put(outside, "keep\n");
  await put(absolute, "keep\n");
  await put(
    join(destDir, INSTALL_LIST_NAME),
    JSON.stringify({
      schemaVersion: 1,
      files: ["../outside.txt", "a/../../outside.txt", absolute, "..", 7],
    }),
  );
  expect(await install()).toBe(0);
  expect(await readFile(outside, "utf8")).toBe("keep\n");
  expect(await readFile(absolute, "utf8")).toBe("keep\n");
  expect(lines.some((l) => l.startsWith("  remove"))).toBe(false);
});

test("a symlinked destination is refused and its target is unchanged", async () => {
  const target = join(root, "pnpm-store/fixture");
  await put(join(target, "SKILL.md"), "managed\n");
  await mkdir(destRoot, { recursive: true });
  await symlink(target, destDir, "dir");
  expect(await install()).toBe(1);
  expect(await readFile(join(target, "SKILL.md"), "utf8")).toBe("managed\n");
  expect(existsSync(join(target, "references"))).toBe(false);
  expect(existsSync(join(target, INSTALL_LIST_NAME))).toBe(false);
  expect(lines.some((l) => l.includes("is a symlink"))).toBe(true);
});

test("a symlinked directory inside the destination is refused", async () => {
  const target = join(root, "elsewhere");
  await mkdir(target, { recursive: true });
  await mkdir(destDir, { recursive: true });
  await symlink(target, join(destDir, "references"), "dir");
  expect(await install()).toBe(1);
  expect(existsSync(join(target, "x.md"))).toBe(false);
  expect(existsSync(join(destDir, "SKILL.md"))).toBe(false);
});

test("a symlinked directory the install would not touch is still refused", async () => {
  const target = join(root, "elsewhere");
  await mkdir(target, { recursive: true });
  await mkdir(destDir, { recursive: true });
  await symlink(target, join(destDir, "mine"), "dir");
  expect(await install()).toBe(1);
  expect(existsSync(join(destDir, "SKILL.md"))).toBe(false);
  expect(lines.some((l) => l.includes("mine is a symlink"))).toBe(true);
});

test("--dry-run writes and removes nothing", async () => {
  expect(await install(true)).toBe(0);
  expect(existsSync(destRoot)).toBe(false);
  expect(lines).toContain("  copy    references/x.md");

  expect(await install()).toBe(0);
  await rm(join(sourceRoot, "fixture/references"), { recursive: true });
  lines = [];
  expect(await install(true)).toBe(0);
  expect(lines).toContain("  remove  references/x.md");
  expect(existsSync(join(destDir, "references/x.md"))).toBe(true);
});

test("agents skills install continues past a refused skill and exits 1", async () => {
  const home = await mkdtemp(join(tmpdir(), "agents-skills-home-"));
  try {
    const target = join(home, "store/code-review");
    await put(join(target, "SKILL.md"), "managed\n");
    await mkdir(join(home, ".agents/skills"), { recursive: true });
    await symlink(target, join(home, ".agents/skills/code-review"), "dir");
    const proc = Bun.spawn(
      [
        process.execPath,
        join(REPO_ROOT, "packages/cli/src/index.ts"),
        "skills",
        "install",
      ],
      {
        env: { ...process.env, HOME: home, USERPROFILE: home },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await proc.exited).toBe(1);
    expect(await readFile(join(target, "SKILL.md"), "utf8")).toBe("managed\n");
    expect(
      existsSync(join(home, ".agents/skills/self-review-checks/SKILL.md")),
    ).toBe(true);
    expect(
      existsSync(join(home, ".agents/skills/pr-feedback-response/SKILL.md")),
    ).toBe(true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
