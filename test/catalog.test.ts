import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppError } from "../src/errors.ts";
import { exportCatalog, loadCatalog, MAX_CATALOG_BYTES, normalizeCatalog, parseCatalogJson } from "../src/catalog.ts";

const fixtureText = await readFile(new URL("./fixtures/catalog.json", import.meta.url), "utf8");

function code(error: unknown): string | undefined {
  return error instanceof AppError ? error.code : undefined;
}

test("catalog revision is stable across entry, token, conflict, and metadata key order", () => {
  const original = parseCatalogJson(fixtureText);
  const shuffled = JSON.parse(fixtureText);
  shuffled.entries.reverse();
  shuffled.entries[4].tokens.reverse();
  shuffled.entries[4].metadata = { a: { b: true }, z: 1 };
  const normalized = normalizeCatalog(shuffled);
  assert.equal(normalized.revision, original.revision);
  assert.deepEqual(normalized.entries.map((entry) => entry.id), ["alpha", "beta", "gamma", "legacy", "off"]);
});

test("export round trip preserves the exact catalog revision", () => {
  const catalog = parseCatalogJson(fixtureText);
  const exported = exportCatalog(catalog);
  const roundTrip = parseCatalogJson(exported);
  assert.equal(roundTrip.revision, catalog.revision);
  assert.deepEqual(roundTrip, catalog);
});

test("supplied revision must match canonical content", () => {
  const catalog = JSON.parse(exportCatalog(parseCatalogJson(fixtureText)));
  catalog.revision = "0".repeat(64);
  assert.throws(() => normalizeCatalog(catalog), (error: unknown) => code(error) === "REVISION_MISMATCH");
});

test("duplicate aliases are rejected as ambiguous", () => {
  const catalog = JSON.parse(fixtureText);
  catalog.entries[1].tokens.push("alpha");
  assert.throws(() => normalizeCatalog(catalog), (error: unknown) => code(error) === "AMBIGUOUS_TOKEN");
});

test("unknown conflict ids are rejected", () => {
  const catalog = JSON.parse(fixtureText);
  catalog.entries[0].conflicts = ["missing"];
  assert.throws(() => normalizeCatalog(catalog), (error: unknown) => code(error) === "CATALOG_SCHEMA");
});

test("literal dangerous-looking metadata keys remain inert, own and revision-bound", () => {
  const source = JSON.parse(fixtureText);
  const payload = JSON.parse('{"__proto__":{"accepted":"data"},"nested":{"__proto__":{"flag":true},"constructor":{"value":"literal"}},"constructor":{"name":"ordinary"}}');
  source.entries[0].metadata = payload;
  const before = ({} as Record<string, unknown>).accepted;
  const normalized = normalizeCatalog(source);
  const entry = normalized.entries.find((candidate) => candidate.id === "alpha");
  assert.ok(entry);
  const metadata = entry.metadata as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(metadata), null);
  assert.equal(Object.hasOwn(metadata, "__proto__"), true);
  assert.equal((metadata["__proto__"] as Record<string, unknown>).accepted, "data");
  const nested = metadata.nested as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(nested), null);
  assert.equal(Object.hasOwn(nested, "__proto__"), true);
  assert.equal((nested["__proto__"] as Record<string, unknown>).flag, true);
  assert.equal(({} as Record<string, unknown>).accepted, before);
  const exported = exportCatalog(normalized);
  const parsed = JSON.parse(exported);
  const output = parsed.entries.find((candidate: { id: string }) => candidate.id === "alpha").metadata;
  assert.deepEqual(output, payload);
  const roundTrip = parseCatalogJson(exported);
  assert.equal(roundTrip.revision, normalized.revision);
  assert.deepEqual(roundTrip, normalized);
  const withoutSpecialKey = JSON.parse(exported);
  const changed = withoutSpecialKey.entries.find((candidate: { id: string }) => candidate.id === "alpha");
  delete changed.metadata["__proto__"];
  delete withoutSpecialKey.revision;
  assert.notEqual(normalizeCatalog(withoutSpecialKey).revision, normalized.revision);
  withoutSpecialKey.revision = normalized.revision;
  assert.throws(() => normalizeCatalog(withoutSpecialKey),
    (error: unknown) => code(error) === "REVISION_MISMATCH");
});

test("entry ordering uses locale-independent ordinal comparison", () => {
  const source = JSON.parse(fixtureText);
  for (const id of ["alpha0", "alpha-1", "a-1"]) {
    source.entries.push({
      id, version: "0.1.0", status: "active",
      tokens: [id], description: "Order fixture", expansion: "Instruction.", conflicts: [],
    });
  }
  const ids = normalizeCatalog(source).entries.map((entry) => entry.id);
  assert.deepEqual(ids, ["a-1", "alpha", "alpha-1", "alpha0", "beta", "gamma", "legacy", "off"]);
  const reverse = structuredClone(source);
  reverse.entries.reverse();
  assert.equal(normalizeCatalog(reverse).revision, normalizeCatalog(source).revision);
});

test("metadata size and depth limits still fail closed for inert nested keys", () => {
  const source = JSON.parse(fixtureText);
  const tooDeep = JSON.parse('{"__proto__":{}}');
  let current = tooDeep["__proto__"];
  for (let depth = 0; depth < 10; depth += 1) {
    current.child = {};
    current = current.child;
  }
  source.entries[0].metadata = tooDeep;
  assert.throws(() => normalizeCatalog(source),
    (error: unknown) => code(error) === "CATALOG_SCHEMA");
});

test("file loading refuses undecodable expansion bytes while preserving a literal Unicode replacement character", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "pb-catalog-encoding-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, "catalog.json");
  const document = { schemaVersion: 1, id: "encoding", version: "1.0.0", entries: [{
    id: "text", version: "1.0.0", status: "active", tokens: ["t"], description: "example", expansion: "café",
  }] };
  const bytes = Buffer.from(JSON.stringify(document));
  const offset = bytes.indexOf(Buffer.from("é"));
  bytes[offset] = 0xff;
  await writeFile(path, bytes);
  await assert.rejects(() => loadCatalog(path), (error: unknown) => error instanceof AppError && error.code === "CATALOG_JSON");
  document.entries[0]!.expansion = "literal \uFFFD";
  await writeFile(path, JSON.stringify(document));
  assert.equal((await loadCatalog(path)).entries[0]?.expansion, "literal \uFFFD");
});

test("file loading admits exactly the catalog byte limit and refuses the next byte", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "pb-catalog-limit-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, "catalog.json");
  const text = fixtureText + " ".repeat(MAX_CATALOG_BYTES - Buffer.byteLength(fixtureText));
  await writeFile(path, text);
  assert.equal((await loadCatalog(path)).revision, parseCatalogJson(fixtureText).revision);
  await writeFile(path, text + " ");
  await assert.rejects(() => loadCatalog(path), (error: unknown) => code(error) === "CATALOG_LIMIT");
});
