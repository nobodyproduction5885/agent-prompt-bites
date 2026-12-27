/**
 * Real installed-package consumer example (Node 24, ESM).
 * Run from an npm prefix containing the locally packed tarball.
 * Checks the new bare import without breaking the original Screen Snip path.
 * No model call, network request, host action, or repository write.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import {
  AppError,
  expandTokens,
  parseCatalogJson,
  productVersion,
} from "@nobodyworld/agent-prompt-bites";
import { expandTokens as expandFromExistingPath } from "@nobodyworld/agent-prompt-bites/dist/index.js";

const require = createRequire(import.meta.url);
const catalogPath = require.resolve("@nobodyworld/agent-prompt-bites/catalogs/default.json");
const catalog = parseCatalogJson(await readFile(catalogPath, "utf8"));
assert.equal(productVersion, "0.1.0");
assert.equal(catalog.id, "nobodyworld-development");
assert.equal(catalog.version, "0.1.0");
assert.equal(catalog.revision, "629538bb039ec7229e7798f29a267413092d347be7b4f1e9ddd7d983eb468f01");

const tokens = ["~cf", "~eh"];
const result = expandTokens(catalog, tokens);
assert.deepEqual(result.inputs, tokens);
assert.deepEqual(result.contributors.map((item) => item.id), ["connector-first", "exact-head"]);
assert.equal(result.catalog.revision, catalog.revision);
assert.deepEqual(result.warnings, []);
assert.deepEqual(result, expandTokens(catalog, tokens));
assert.deepEqual(result, expandFromExistingPath(catalog, tokens));
assert.throws(
  () => expandTokens(catalog, ["~cf", "~unknown"]),
  (error) => error instanceof AppError && error.code === "UNKNOWN_TOKEN",
);

const declarations = await readFile(
  require.resolve("@nobodyworld/agent-prompt-bites/dist/index.d.ts"),
  "utf8",
);
assert.ok(declarations.includes("expandTokens"), "Installed TypeScript declarations must expose expansion.");

process.stdout.write(`${JSON.stringify({
  ok: true,
  interface: "bare-and-existing-esm",
  catalog: { id: catalog.id, version: catalog.version, revision: catalog.revision },
  contributorIds: result.contributors.map((item) => item.id),
  unknownToken: "UNKNOWN_TOKEN",
  declarations: "present",
})}\n`);
