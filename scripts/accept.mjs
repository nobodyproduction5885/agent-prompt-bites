import { createHash } from "node:crypto";
import { copyFile, lstat, mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { selectPackEntry } from "./pack-metadata.mjs";
import { persistEvidenceExclusive, persistPackageExclusive, selectEvidencePath } from "./accept-evidence.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Scratch is exclusive and disposable; never clear a previous .artifacts receipt.
const observations = [];
let temp = null;
let tempIdentity = null;
let reportPath = null;
let packagePath = null;
let packagePersisted = false;
let cleanup = "NOT_RUN";
let failure = null;
let disposition = "FAIL";
let stage = "preflight";
const npmCli = process.env.npm_execpath;

function command(program, args, cwd) {
  const result = spawnSync(program, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, npm_config_offline: "true", npm_config_audit: "false", npm_config_fund: "false" },
  });
  if (result.error) {
    return { status: -1, stdout: result.stdout ?? "", stderr: `${result.stderr ?? ""}${result.error.name}: ${result.error.message}` };
  }
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}
function npmCommand(args, cwd) {
  if (!npmCli) return { status: -1, stdout: "", stderr: "npm_execpath is unavailable; run acceptance through npm run accept." };
  return command(process.execPath, [npmCli, ...args], cwd);
}
function require(condition, message) { if (!condition) throw new Error(message); }
function parse(result) { return JSON.parse(result.stdout); }
function sha256(bytes) { return createHash("sha256").update(bytes).digest("hex"); }

try {
  reportPath = await selectEvidencePath(process.env.PROMPT_BITES_ACCEPT_REPORT_PATH, root);
  stage = "manifest-validation";
  const sourceManifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  require(sourceManifest.name === "@nobodyworld/agent-prompt-bites", "Unexpected source package identity.");
  const expectedArchive = `${sourceManifest.name.replace(/^@/u, "").replace("/", "-")}-${sourceManifest.version}.tgz`;
  stage = "preflight";
  packagePath = await selectEvidencePath(
    process.env.PROMPT_BITES_ACCEPT_PACKAGE_PATH, root, undefined, expectedArchive,
  );
  if (!npmCli) {
    const error = new Error("NPM_EXEC_PATH_UNAVAILABLE");
    error.blocked = true;
    throw error;
  }
  temp = await mkdtemp(join(tmpdir(), "prompt-bites-accept-"));
  tempIdentity = await lstat(temp);
  const packageDir = join(temp, "package");
  await mkdir(packageDir);
  stage = "cli-acceptance";
  const packed = npmCommand(["pack", "--json", "--pack-destination", packageDir], root);
  require(packed.status === 0, `npm pack failed: ${packed.stdout}${packed.stderr}`);
  const packInfo = selectPackEntry(JSON.parse(packed.stdout), sourceManifest.name, sourceManifest.version);
  const tgz = join(packageDir, packInfo.filename);
  const installRoot = join(temp, "installed");
  const installed = npmCommand(["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", installRoot, tgz], temp);
  require(installed.status === 0, `offline install failed: ${installed.stdout}${installed.stderr}`);

  const installedPackage = join(installRoot, "node_modules", "@nobodyworld", "agent-prompt-bites");
  const installedManifest = JSON.parse(await readFile(join(installedPackage, "package.json"), "utf8"));
  require(installedManifest.name === sourceManifest.name && installedManifest.version === sourceManifest.version,
    "Installed package identity differs from the requested source.");
  require(installedManifest.bin?.["prompt-bites"] === "./dist/cli.js", "Packaged CLI bin mapping is missing or wrong.");
  const cli = join(installedPackage, "dist", "cli.js");
  const catalog = join(installedPackage, "catalogs", "default.json");
  const unrelatedCwd = join(temp, "cwd");
  await mkdir(unrelatedCwd);
  const runCli = (args) => command(process.execPath, [cli, ...args], unrelatedCwd);

  const cases = [
    ["info"],
    ["list", "--catalog", catalog],
    ["show", "--catalog", catalog, "--token", "~rp"],
    ["validate", "--catalog", catalog],
    ["explain", "--catalog", catalog, "--token", "~cf", "--token", "~eh"],
  ];
  for (const args of cases) {
    const result = runCli(args);
    require(result.status === 0, `${args[0]} failed: ${result.stdout}${result.stderr}`);
    require(parse(result).ok === true, `${args[0]} did not return ok:true.`);
  }

  const expansionArgs = ["expand", "--catalog", catalog, "--token", "~cf", "--token", "~eh"];
  const first = runCli(expansionArgs);
  const second = runCli(expansionArgs);
  require(first.status === 0 && second.status === 0, "Packaged expansion failed.");
  require(first.stdout === second.stdout, "Fresh packaged expansion was not byte-deterministic.");

  const negative = runCli(["expand", "--catalog", catalog, "--token", "missing"]);
  require(negative.status !== 0, "Unknown token unexpectedly succeeded.");
  require(parse(negative).error.code === "UNKNOWN_TOKEN", "Unknown token returned the wrong machine error.");

  const packageBytes = await readFile(tgz);
  if (packagePath !== null) {
    await persistPackageExclusive(packagePath, packageBytes);
    const retainedBytes = await readFile(packagePath);
    require(retainedBytes.length === packageBytes.length &&
      sha256(retainedBytes) === sha256(packageBytes), "Retained package bytes did not match the acceptance archive.");
    packagePersisted = true;
  }
  observations.push({
    id: "cli-acceptance",
    status: "PASS",
    executed: true,
    scenarios: cases.length + 3,
    cleanup: "PASS",
    detail: "Packed locally, installed with npm --offline into a temporary prefix, exercised the installed packaged CLI from an unrelated cwd, proved deterministic repeated expansion and machine-readable negative behavior.",
    artifact: { file: basename(tgz), sha256: sha256(packageBytes),
      bytes: packageBytes.length, persisted: packagePersisted },
  });

  // Exercise the installed ESM library from a separate consumer module.
  // The module lives at the temporary npm prefix, so bare package resolution
  // uses only the installed tarball, not repository-relative TypeScript.
  stage = "installed-library-consumer";
  const consumerPath = join(installRoot, "consumer.mjs");
  await copyFile(join(root, "examples", "packaged-consumer.mjs"), consumerPath);
  const firstConsumer = command(process.execPath, [consumerPath], unrelatedCwd);
  require(firstConsumer.status === 0, `First packaged consumer failed: ${firstConsumer.stdout}${firstConsumer.stderr}`);
  const secondConsumer = command(process.execPath, [consumerPath], unrelatedCwd);
  require(secondConsumer.status === 0, `Second packaged consumer failed: ${secondConsumer.stdout}${secondConsumer.stderr}`);
  require(firstConsumer.stdout === secondConsumer.stdout, "Independent installed-library runs differ.");
  const consumer = parse(firstConsumer);
  require(consumer.ok === true && consumer.interface === "bare-and-existing-esm" &&
    consumer.catalog?.revision === "629538bb039ec7229e7798f29a267413092d347be7b4f1e9ddd7d983eb468f01" &&
    consumer.declarations === "present" && consumer.unknownToken === "UNKNOWN_TOKEN" &&
    JSON.stringify(consumer.contributorIds) === JSON.stringify(["connector-first", "exact-head"]),
    "Packaged consumer identity or fail-closed expectations differ.");
  observations.push({
    id: "installed-library-consumer",
    status: "PASS",
    executed: true,
    scenarios: 3,
    cleanup: "PASS",
    detail: "Real installed tarball resolved by bare ESM and existing deep ESM paths from a separate consumer module; TypeScript declarations, catalog revision, contributor order, unknown-token refusal, and two byte-identical runs checked.",
  });
} catch (error) {
  failure = String(error?.message ?? error).slice(0, 2048);
  disposition = error?.blocked || stage === "preflight" ||
    /ENOTCACHED|ENOSPC|EACCES/u.test(failure) ? "BLOCKED" : "FAIL";
  observations.push({
    id: stage,
    status: disposition,
    executed: stage !== "preflight",
    scenarios: 0,
    cleanup: "NOT_RUN",
    detail: failure,
  });
} finally {
  if (temp !== null) {
    try {
      const current = await lstat(temp);
      if (!tempIdentity || current.dev !== tempIdentity.dev || current.ino !== tempIdentity.ino ||
          !current.isDirectory() || current.isSymbolicLink()) {
        throw new Error("SCRATCH_IDENTITY_CHANGED");
      }
      await rm(temp, { recursive: true, force: false });
      cleanup = "PASS";
    } catch (error) {
      cleanup = "FAIL";
      failure ??= `CleanupError: ${String(error?.message ?? error).slice(0, 256)}`;
    }
  }
}

for (const observation of observations) observation.cleanup = cleanup;
const npmVersion = npmCommand(["--version"], root);
const report = {
  schemaVersion: 1,
  target: "packaged-cli",
  status: cleanup === "FAIL" ? "FAIL" : failure === null && cleanup === "PASS" ? "PASS" : disposition,
  node: process.version,
  npm: npmVersion.status === 0 ? npmVersion.stdout.trim() : "unavailable",
  networkPolicy: "npm package installation used --offline; runtime CLI contains no network client",
  observations,
  cleanup,
  failure,
  evidence: { mode: reportPath === null
    ? (Object.hasOwn(process.env, "PROMPT_BITES_ACCEPT_REPORT_PATH") ? "blocked" : "stdout-only")
    : "caller-selected", persisted: false },
  packageOutput: {
    mode: packagePath === null
      ? (Object.hasOwn(process.env, "PROMPT_BITES_ACCEPT_PACKAGE_PATH") ? "blocked" : "temporary-only")
      : "caller-selected",
    persisted: packagePersisted,
  },
};
if (reportPath !== null) {
  try {
    await persistEvidenceExclusive(reportPath, {
      ...report, evidence: { mode: "caller-selected", persisted: true },
    });
    report.evidence.persisted = true;
  } catch {
    report.status = "FAIL";
    report.failure ??= "EVIDENCE_WRITE_FAILED";
  }
}
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (report.status !== "PASS") process.exitCode = report.status === "BLOCKED" ? 2 : 1;
