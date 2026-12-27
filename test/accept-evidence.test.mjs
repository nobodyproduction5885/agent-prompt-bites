import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { persistEvidenceExclusive, persistPackageExclusive, selectEvidencePath } from "../scripts/accept-evidence.mjs";

async function fixture(operation) {
  const root = await mkdtemp(join(tmpdir(), "prompt-bites-evidence-test-"));
  const repo = join(root, "source");
  const evidence = join(root, "approved-run", "evidence");
  await mkdir(repo);
  await mkdir(evidence, { recursive: true });
  try { await operation({ root, repo, evidence, target: join(evidence, "result.json") }); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test("no selected destination means stdout-only; explicit invalid paths refuse", async () => {
  await fixture(async ({ repo, target }) => {
    assert.equal(await selectEvidencePath(undefined, repo), null);
    for (const invalid of ["", "relative/result.json", join(repo, "report.txt")]) {
      await assert.rejects(() => selectEvidencePath(invalid, repo, []),
        (error) => error.code === "EVIDENCE_TARGET_INVALID");
    }
    assert.equal(await selectEvidencePath(target, repo, []), resolve(target));
  });
});

test("source, scratch and linked destinations refuse before writing", async () => {
  await fixture(async ({ root, repo, evidence }) => {
    const sourceResult = join(repo, "result.json");
    await assert.rejects(() => selectEvidencePath(sourceResult, repo, []),
      (error) => error.code === "EVIDENCE_LOCATION_UNSAFE");
    await assert.rejects(() => selectEvidencePath(join(evidence, "result.json"), repo, [root]),
      (error) => error.code === "EVIDENCE_LOCATION_UNSAFE");
  });
});

test("exclusive output preserves a prior failure byte-for-byte after a retry", async () => {
  await fixture(async ({ repo, target }) => {
    const approved = await selectEvidencePath(target, repo, []);
    const failed = { status: "FAIL", failure: "first attempt" };
    await persistEvidenceExclusive(approved, failed);
    const original = await readFile(approved);
    await assert.rejects(() => selectEvidencePath(target, repo, []),
      (error) => error.code === "EVIDENCE_ALREADY_EXISTS");
    await assert.rejects(() => persistEvidenceExclusive(approved, { status: "PASS" }),
      (error) => error.code === "EEXIST");
    assert.deepEqual(await readFile(approved), original);
    assert.deepEqual(JSON.parse(original.toString("utf8")), failed);
  });
});

test("missing existing evidence directory and files refuse; no implicit allocation", async () => {
  await fixture(async ({ root, repo, target }) => {
    const unknown = join(root, "not-allocated", "result.json");
    await assert.rejects(() => selectEvidencePath(unknown, repo, []),
      (error) => error.code === "EVIDENCE_DIRECTORY_UNAVAILABLE");
    const first = await selectEvidencePath(target, repo, []);
    assert.equal(first, resolve(target));
    await writeFile(target, "original");
    await assert.rejects(() => selectEvidencePath(target, repo, []),
      (error) => error.code === "EVIDENCE_ALREADY_EXISTS");
    assert.equal(await readFile(target, "utf8"), "original");
  });
});

test("missing npm invocation reports BLOCKED JSON without retaining invented evidence", () => {
  const script = fileURLToPath(new URL("../scripts/accept.mjs", import.meta.url));
  const run = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    env: { ...process.env, npm_execpath: "" },
  });
  assert.equal(run.status, 2, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.status, "BLOCKED");
  assert.equal(report.cleanup, "NOT_RUN");
  assert.equal(report.evidence.mode, "stdout-only");
  assert.equal(report.evidence.persisted, false);
  assert.equal(report.observations[0].executed, false);
});

test("explicit unapproved target blocks before pack and cannot erase an old file", async () => {
  await fixture(async ({ repo }) => {
    const target = join(repo, "result.json");
    await writeFile(target, "prior");
    const script = fileURLToPath(new URL("../scripts/accept.mjs", import.meta.url));
    const run = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      env: { ...process.env, npm_execpath: "", PROMPT_BITES_ACCEPT_REPORT_PATH: target },
    });
    assert.equal(run.status, 2, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.status, "BLOCKED");
    assert.equal(report.evidence.mode, "blocked");
    assert.equal(report.evidence.persisted, false);
    assert.equal(report.cleanup, "NOT_RUN");
    assert.equal(await readFile(target, "utf8"), "prior");
  });
});

test("exact package filename is required and binary archive is never overwritten", async () => {
  await fixture(async ({ repo, evidence }) => {
    const name = "nobodyworld-agent-prompt-bites-0.1.0.tgz";
    const target = join(evidence, name);
    const bytes = Buffer.from([0, 255, 8, 45, 80, 66]);
    await assert.rejects(
      () => selectEvidencePath(join(evidence, "other.tgz"), repo, [], name),
      (error) => error.code === "EVIDENCE_TARGET_INVALID",
    );
    assert.equal(await selectEvidencePath(target, repo, [], name), resolve(target));
    await persistPackageExclusive(target, bytes);
    assert.deepEqual(await readFile(target), bytes);
    await assert.rejects(
      () => persistPackageExclusive(target, Buffer.from("replacement")),
      (error) => error.code === "EEXIST",
    );
    await assert.rejects(
      () => selectEvidencePath(target, repo, [], name),
      (error) => error.code === "EVIDENCE_ALREADY_EXISTS",
    );
    assert.deepEqual(await readFile(target), bytes);
  });
});
