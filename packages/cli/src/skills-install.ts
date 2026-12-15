/**
 * Install one skill directory into a skills root (for example ~/.agents/skills).
 *
 * Copies every regular file under the skill's source directory, records what it
 * wrote in INSTALL_LIST_NAME, and on the next install removes files from that
 * list that the new version no longer ships. Files not on the list are left
 * alone. Refuses to write through symlinks, which is what a pnpm-linked skill
 * is.
 */

import type { Dirent } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import type { SkillManifestEntry } from "./skills-pack";

/** File list written into each installed skill directory. */
export const INSTALL_LIST_NAME = ".agents-install.json";

type InstallList = {
  readonly schemaVersion: 1;
  readonly files: readonly string[];
};

export type InstallSkillOptions = {
  readonly skill: SkillManifestEntry;
  /** Directory holding skills.json; `skill.path` is relative to it. */
  readonly sourceRoot: string;
  /** Skills root to install into; the skill lands in `<destRoot>/<id>/`. */
  readonly destRoot: string;
  readonly dryRun: boolean;
  readonly log?: (line: string) => void;
  readonly error?: (line: string) => void;
};

/** Relative path inside `root`, in POSIX form, or null if it escapes `root`. */
function containedRelative(root: string, candidate: string): string | null {
  if (candidate.length === 0 || isAbsolute(candidate)) {
    return null;
  }
  if (/^[A-Za-z]:/.test(candidate) || candidate.startsWith("\\")) {
    return null;
  }
  const rel = relative(root, join(root, normalize(candidate)));
  if (rel.length === 0 || rel === ".." || rel.startsWith(`..${sep}`)) {
    return null;
  }
  if (isAbsolute(rel)) {
    return null;
  }
  return rel.split(sep).join("/");
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path);
  } catch (e) {
    // ENOTDIR: a parent is a regular file, so nothing can exist at `path`.
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw e;
  }
}

/** Regular files under `dir`, as sorted POSIX paths relative to it. */
async function listSourceFiles(
  dir: string,
  warn: (line: string) => void,
): Promise<string[]> {
  const out: string[] = [];
  async function walk(rel: string): Promise<void> {
    const entries = await readdir(join(dir, rel), { withFileTypes: true });
    for (const entry of entries) {
      const childRel = rel.length === 0 ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(childRel);
      } else if (entry.isFile()) {
        if (childRel !== INSTALL_LIST_NAME) {
          out.push(childRel);
        }
      } else {
        warn(`Skipping non-regular source entry: ${join(dir, childRel)}`);
      }
    }
  }
  await walk("");
  return out.sort();
}

/** Previous install's file list; entries that escape `destDir` are dropped. */
async function readInstallList(
  destDir: string,
  warn: (line: string) => void,
): Promise<string[]> {
  const listPath = join(destDir, INSTALL_LIST_NAME);
  const st = await lstatOrNull(listPath);
  if (st === null || !st.isFile()) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(listPath, "utf8"));
  } catch {
    warn(`Ignoring unreadable ${listPath}; nothing will be removed.`);
    return [];
  }
  const files = (parsed as { files?: unknown }).files;
  if (!Array.isArray(files)) {
    warn(
      `Ignoring ${listPath} without a files array; nothing will be removed.`,
    );
    return [];
  }
  const kept: string[] = [];
  for (const entry of files) {
    const rel =
      typeof entry === "string" ? containedRelative(destDir, entry) : null;
    if (rel === null || rel === INSTALL_LIST_NAME) {
      warn(`Ignoring install list entry outside the skill: ${String(entry)}`);
      continue;
    }
    kept.push(rel);
  }
  return kept;
}

/**
 * First symlink at `destDir` or on the way to any of `relPaths` inside it, or
 * null. A symlink there would send writes or deletes outside the skill.
 */
async function findSymlink(
  destDir: string,
  relPaths: readonly string[],
): Promise<string | null> {
  const checked = new Set<string>();
  const candidates = [destDir];
  for (const rel of relPaths) {
    const parts = rel.split("/");
    for (let i = 1; i <= parts.length; i += 1) {
      candidates.push(join(destDir, ...parts.slice(0, i)));
    }
  }
  for (const path of candidates) {
    if (checked.has(path)) {
      continue;
    }
    checked.add(path);
    const st = await lstatOrNull(path);
    if (st?.isSymbolicLink()) {
      return path;
    }
  }
  return await findDirectorySymlinkInside(destDir);
}

/** First symlink to a directory anywhere below `dir`, without following links. */
async function findDirectorySymlinkInside(dir: string): Promise<string | null> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const target = await stat(path).catch(() => null);
      if (target?.isDirectory()) {
        return path;
      }
    } else if (entry.isDirectory()) {
      const found = await findDirectorySymlinkInside(path);
      if (found !== null) {
        return found;
      }
    }
  }
  return null;
}

/** Remove now-empty directories from `rel`'s parent up to (not including) destDir. */
async function pruneEmptyParents(destDir: string, rel: string): Promise<void> {
  let dir = dirname(join(destDir, rel));
  while (dir !== destDir && dir.startsWith(destDir + sep)) {
    try {
      await rmdir(dir);
    } catch {
      return;
    }
    dir = dirname(dir);
  }
}

/** Install `skill` into `<destRoot>/<id>/`. Returns a process exit code. */
export async function installSkill(opts: InstallSkillOptions): Promise<number> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const error = opts.error ?? ((line: string) => console.error(line));
  const { skill, sourceRoot, destRoot, dryRun } = opts;

  const id = skill.id;
  if (!/^[A-Za-z0-9._-]+$/.test(id) || id === "." || id === "..") {
    error(`Refusing skill id that is not a plain directory name: ${id}`);
    return 1;
  }
  const skillFile = join(sourceRoot, skill.path);
  const skillFileStat = await lstatOrNull(skillFile);
  if (skillFileStat === null || !skillFileStat.isFile()) {
    error(`Missing skill file: ${skillFile}`);
    return 1;
  }
  const srcDir = dirname(skillFile);
  const destDir = join(destRoot, id);

  const destStat = await lstatOrNull(destDir);
  if (
    destStat !== null &&
    !destStat.isDirectory() &&
    !destStat.isSymbolicLink()
  ) {
    error(`Refusing ${destDir}: it exists and is not a directory.`);
    return 1;
  }

  const files = await listSourceFiles(srcDir, error);
  const previous = await readInstallList(destDir, error);
  const shipped = new Set(files);
  const removals = previous.filter((rel) => !shipped.has(rel)).sort();

  const link = await findSymlink(destDir, [
    ...files,
    ...removals,
    INSTALL_LIST_NAME,
  ]);
  if (link !== null) {
    const what = link === destDir ? "it" : link;
    error(
      `Refusing ${destDir}: ${what} is a symlink, possibly managed by pnpm. Nothing was changed there. Remove the link to install a copy.`,
    );
    return 1;
  }

  log(`Source: ${srcDir}`);
  log(`Destination: ${destDir}`);
  for (const rel of files) {
    log(`  copy    ${rel}`);
  }
  for (const rel of removals) {
    log(`  remove  ${rel}`);
  }

  if (dryRun) {
    log("(dry-run: no files written)");
    return 0;
  }

  try {
    await applyInstall(srcDir, destDir, files, removals);
  } catch (e) {
    error(
      `Failed to install ${id} into ${destDir}: ${(e as Error).message}. Files listed above may be partly updated; remove the directory and reinstall.`,
    );
    return 1;
  }
  log(
    `Installed ${files.length} file(s), removed ${removals.length}: ${destDir}`,
  );
  return 0;
}

async function applyInstall(
  srcDir: string,
  destDir: string,
  files: readonly string[],
  removals: readonly string[],
): Promise<void> {
  for (const rel of removals) {
    const target = join(destDir, rel);
    const st = await lstatOrNull(target);
    if (st?.isFile()) {
      await unlink(target);
      await pruneEmptyParents(destDir, rel);
    }
  }
  for (const rel of files) {
    const src = join(srcDir, rel);
    const dest = join(destDir, rel);
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(src, dest);
    const { mode } = await lstat(src);
    await chmod(dest, mode & 0o777);
  }
  const list: InstallList = { schemaVersion: 1, files: [...files] };
  await writeFile(
    join(destDir, INSTALL_LIST_NAME),
    `${JSON.stringify(list, null, 2)}\n`,
    "utf8",
  );
}
