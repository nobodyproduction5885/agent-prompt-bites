import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import test from "node:test";
import { AppError, formatCliError } from "../src/errors.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const cli = join(root, "src", "cli.ts");
const catalog = join(here, "fixtures", "catalog.json");

function run(args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", cwd: root });
  return { ...result, json: JSON.parse(result.stdout) };
}

test("info is bounded machine-readable JSON", () => {
  const result = run(["info"]);
  assert.equal(result.status, 0);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.result.network, "none");
  assert.ok(result.stdout.length < 32_000);
});

test("list/show/validate/explain expose stable catalog identity", () => {
  for (const args of [
    ["list", "--catalog", catalog],
    ["show", "--catalog", catalog, "--token", "alpha"],
    ["validate", "--catalog", catalog],
    ["explain", "--catalog", catalog, "--token", "alpha"],
  ]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.json.ok, true);
  }
});

test("repeated expand calls are byte-identical", () => {
  const args = ["expand", "--catalog", catalog, "--token", "alpha", "--token", "legacy"];
  const first = run(args);
  const second = run(args);
  assert.equal(first.status, 0);
  assert.equal(first.stdout, second.stdout);
});

test("unknown token is nonzero and machine-readable", () => {
  const result = run(["expand", "--catalog", catalog, "--token", "missing"]);
  assert.equal(result.status, 2);
  assert.equal(result.json.ok, false);
  assert.equal(result.json.error.code, "UNKNOWN_TOKEN");
});

test("bounded error rendering retains the command and error code when reporting many fields", () => {
  const error = new AppError("CATALOG_SCHEMA", "Unknown catalog fields.", { fields: Array(60).fill("field") });
  const output = formatCliError("validate", error, 512);
  assert.ok(Buffer.byteLength(output) <= 512);
  assert.deepEqual(JSON.parse(output), {
    ok: false, command: "validate", error: { code: "CATALOG_SCHEMA", message: "Error details exceed the CLI output limit." },
  });
  assert.deepEqual(JSON.parse(formatCliError("validate", error, 4096)).error.detail, error.detail);
});
