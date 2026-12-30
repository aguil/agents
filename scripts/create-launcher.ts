#!/usr/bin/env bun

import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const distDir = "dist";

/**
 * Oldest Bun the launcher will run. Older versions decode brotli responses
 * with a vulnerable decoder (CVE-2026-111497). Keep aligned with engines.bun
 * in distribution/npm/cli-package.manifest.json.
 */
export const MIN_BUN_VERSION = "1.4.4";

/**
 * Node shebang shim: npm/npx always have Node; Bun may only exist as this
 * package's dependency after `npm install`. Resolve that first, then
 * BUN_INSTALL / PATH, then re-exec the Bun-targeted bundle (import.meta.main).
 * A candidate only wins if it is an executable file, is not the bun package's
 * pre-postinstall placeholder, and is at least MIN_BUN_VERSION, so a broken or
 * outdated Bun never shadows a good one.
 */
export function launcherScript(bundleFile: string): string {
  return `${[
    "#!/usr/bin/env node",
    "",
    'import { spawn, spawnSync } from "node:child_process";',
    "import {",
    "  accessSync,",
    "  constants as FsConstants,",
    "  readFileSync,",
    "  statSync,",
    '} from "node:fs";',
    'import { createRequire } from "node:module";',
    'import { delimiter, dirname, join, resolve } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    "",
    "const launcherDir = dirname(fileURLToPath(import.meta.url));",
    `const bundlePath = resolve(launcherDir, "${bundleFile}");`,
    'const bunBinaryName = process.platform === "win32" ? "bun.exe" : "bun";',
    "",
    "// The bun npm package ships bin/bun.exe on every platform as a small shell",
    "// placeholder; its postinstall swaps in the real binary. Installers that",
    "// skip scripts (--ignore-scripts, pnpm, aube) leave the placeholder behind.",
    'const bunPlaceholderMarker = "postinstall script was not run";',
    "const bunPlaceholderMaxBytes = 4096;",
    "let bunPlaceholderDir = null;",
    `const minBunVersion = "${MIN_BUN_VERSION}";`,
    "const outdatedBuns = [];",
    "",
    "function isBunPlaceholder(candidate, size) {",
    "  if (size > bunPlaceholderMaxBytes) {",
    "    return false;",
    "  }",
    "  try {",
    '    return readFileSync(candidate, "utf8").includes(bunPlaceholderMarker);',
    "  } catch {",
    "    return false;",
    "  }",
    "}",
    "",
    "function isUsableBun(candidate) {",
    "  try {",
    "    const stats = statSync(candidate);",
    "    if (!stats.isFile()) {",
    "      return false;",
    "    }",
    "    if (isBunPlaceholder(candidate, stats.size)) {",
    "      bunPlaceholderDir = dirname(dirname(candidate));",
    "      return false;",
    "    }",
    "    accessSync(candidate, FsConstants.X_OK);",
    "    return true;",
    "  } catch {",
    "    return false;",
    "  }",
    "}",
    "",
    "function parseVersion(text) {",
    "  const match = /^(\\d+)\\.(\\d+)\\.(\\d+)/.exec(text.trim());",
    "  return match === null ? null : match.slice(1).map(Number);",
    "}",
    "",
    "function isAtLeastMinBun(version) {",
    "  const actual = parseVersion(version);",
    "  if (actual === null) {",
    "    return false;",
    "  }",
    "  const minimum = parseVersion(minBunVersion);",
    "  for (let i = 0; i < minimum.length; i++) {",
    "    if (actual[i] !== minimum[i]) {",
    "      return actual[i] > minimum[i];",
    "    }",
    "  }",
    "  return true;",
    "}",
    "",
    "// The bun package's own version is already known; any other Bun is asked.",
    "function hasSupportedVersion(candidate, knownVersion) {",
    "  const version =",
    "    knownVersion ??",
    '    spawnSync(candidate, ["--version"], {',
    '      encoding: "utf8",',
    '      stdio: ["ignore", "pipe", "ignore"],',
    "      timeout: 5000,",
    "    }).stdout ??",
    '    "";',
    "  if (isAtLeastMinBun(version)) {",
    "    return true;",
    "  }",
    '  outdatedBuns.push(candidate + " (" + (version.trim() || "unknown version") + ")");',
    "  return false;",
    "}",
    "",
    "function resolveBunExecutable() {",
    "  const candidates = [];",
    "  let packageVersion;",
    "  let packageCandidates = 0;",
    "",
    "  try {",
    "    const require = createRequire(import.meta.url);",
    '    const bunPkgJson = require.resolve("bun/package.json");',
    "    const bunPkgDir = dirname(bunPkgJson);",
    '    packageVersion = JSON.parse(readFileSync(bunPkgJson, "utf8")).version;',
    "    // bin/bun.exe is the package's bin entry on macOS and Linux too.",
    '    candidates.push(join(bunPkgDir, "bin", "bun.exe"));',
    '    if (bunBinaryName !== "bun.exe") {',
    '      candidates.push(join(bunPkgDir, "bin", bunBinaryName));',
    "    }",
    "    packageCandidates = candidates.length;",
    "  } catch {",
    "    // Dependency not installed (local dist/ without npm pack deps).",
    "  }",
    "",
    "  const bunInstall = process.env.BUN_INSTALL;",
    '  if (typeof bunInstall === "string" && bunInstall.length > 0) {',
    '    candidates.push(join(bunInstall, "bin", bunBinaryName));',
    "  }",
    "",
    '  const pathEnv = process.env.PATH ?? "";',
    "  for (const dir of pathEnv.split(delimiter)) {",
    "    if (dir.length === 0) {",
    "      continue;",
    "    }",
    "    candidates.push(join(dir, bunBinaryName));",
    "  }",
    "",
    "  for (const [index, candidate] of candidates.entries()) {",
    "    const knownVersion = index < packageCandidates ? packageVersion : undefined;",
    "    if (isUsableBun(candidate) && hasSupportedVersion(candidate, knownVersion)) {",
    "      return candidate;",
    "    }",
    "  }",
    "  return null;",
    "}",
    "",
    "const bunBin = resolveBunExecutable();",
    "if (bunBin === null) {",
    "  console.error(",
    '    "@aguil/agents requires Bun >= " +',
    "      minBunVersion +",
    '      " to run, but " +',
    "      (outdatedBuns.length > 0",
    '        ? "only an unsupported version was found: " + outdatedBuns.join(", ")',
    '        : "no bun executable was found."),',
    "  );",
    "  if (bunPlaceholderDir !== null) {",
    "    console.error(",
    '      "The bun dependency was installed without its postinstall script, so it has no binary.",',
    "    );",
    '    console.error("Run it manually: cd " + bunPlaceholderDir + " && node install.js");',
    "  } else {",
    "    console.error(",
    '      "Reinstall the package (npm install -g @aguil/agents) so the bun dependency is present,",',
    "    );",
    "  }",
    '  console.error("or install Bun from https://bun.sh and ensure it is on PATH.");',
    "  process.exitCode = 1;",
    "} else {",
    "  const child = spawn(bunBin, [bundlePath, ...process.argv.slice(2)], {",
    '    stdio: "inherit",',
    "    env: process.env,",
    "  });",
    '  child.on("error", (err) => {',
    '    console.error("Failed to start Bun at " + bunBin + ": " + err.message);',
    "    process.exitCode = 1;",
    "  });",
    '  child.on("exit", (code, signal) => {',
    "    if (signal) {",
    "      process.kill(process.pid, signal);",
    "      return;",
    "    }",
    "    process.exitCode = code ?? 1;",
    "  });",
    "}",
    "",
  ].join("\n")}`;
}

async function main(): Promise<void> {
  await mkdir(distDir, { recursive: true });

  const agentsPath = join(distDir, "agents");
  await writeFile(agentsPath, launcherScript("index.js"), "utf8");
  await chmod(agentsPath, 0o755);
  process.stdout.write(`Created launcher at ${agentsPath}\n`);

  const agentsdPath = join(distDir, "agentsd");
  await writeFile(agentsdPath, launcherScript("agentsd.js"), "utf8");
  await chmod(agentsdPath, 0o755);
  process.stdout.write(`Created launcher at ${agentsdPath}\n`);
}

if (import.meta.main) {
  await main();
}
