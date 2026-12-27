import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { draftReadOnlyReceipt } from "../examples/read-only-handoff.ts";
import type { CandidateReadOnlyRequest, CallerReportedObservations } from "../examples/read-only-handoff.ts";
import { AppError } from "../src/errors.ts";
import { parseCatalogJson } from "../src/catalog.ts";
import { expandTokens, explainTokens, findByToken } from "../src/expand.ts";

const catalog = parseCatalogJson(await readFile(new URL("./fixtures/catalog.json", import.meta.url), "utf8"));
function code(error: unknown): string | undefined { return error instanceof AppError ? error.code : undefined; }

test("aliases resolve to the same entry", () => {
  assert.equal(findByToken(catalog, "a").id, "alpha");
  assert.equal(findByToken(catalog, "alpha").id, "alpha");
});

test("single expansion is deterministic", () => {
  assert.deepEqual(expandTokens(catalog, ["alpha"]), expandTokens(catalog, ["alpha"]));
  assert.equal(expandTokens(catalog, ["alpha"]).expansion, "Alpha instruction.");
});

test("multi-bite composition preserves requested order with an explicit delimiter", () => {
  assert.equal(expandTokens(catalog, ["alpha", "legacy"]).expansion, "Alpha instruction.\n\nLegacy instruction.");
  assert.equal(expandTokens(catalog, ["legacy", "alpha"]).expansion, "Legacy instruction.\n\nAlpha instruction.");
});

test("deprecated entries expand but return a warning", () => {
  const result = expandTokens(catalog, ["legacy"]);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0] as string, /deprecated/);
});

test("unknown tokens fail explicitly", () => {
  assert.throws(() => expandTokens(catalog, ["missing"]), (error: unknown) => code(error) === "UNKNOWN_TOKEN");
});

test("disabled entries cannot be expanded", () => {
  assert.throws(() => expandTokens(catalog, ["off"]), (error: unknown) => code(error) === "DISABLED_BITE");
});

test("duplicate resolved entries are refused", () => {
  assert.throws(() => expandTokens(catalog, ["a", "alpha"]), (error: unknown) => code(error) === "DUPLICATE_BITE");
});

test("conflicting selections are refused in either declaration direction", () => {
  assert.throws(() => expandTokens(catalog, ["beta", "gamma"]), (error: unknown) => code(error) === "BITE_CONFLICT");
  assert.throws(() => expandTokens(catalog, ["gamma", "beta"]), (error: unknown) => code(error) === "BITE_CONFLICT");
});

test("explain returns composition facts without changing expansion semantics", () => {
  const result = explainTokens(catalog, ["alpha", "legacy"]);
  assert.equal(result.composition.delimiter, "\n\n");
  assert.equal(result.contributors.length, 2);
  assert.equal(result.composition.expansionBytes, Buffer.byteLength("Alpha instruction.\n\nLegacy instruction.", "utf8"));
});

const exampleCatalogPath = fileURLToPath(new URL("./fixtures/catalog.json", import.meta.url));
function exampleRequest(): CandidateReadOnlyRequest {
  return {
    requestId: "source-review-01",
    expectedHead: "1".repeat(40),
    catalog: { id: catalog.id, version: catalog.version, revision: catalog.revision },
    tokens: ["alpha", "legacy"],
    target: "synthetic fixture",
    task: "Inspect prior qualification without repository writes.",
    permission: "read-only",
  };
}
function exampleObservations(): CallerReportedObservations {
  return {
    performed: ["Catalog read"],
    verified: ["Catalog revision observed"],
    notRun: ["Full engineering qualification"],
    outsideAuthorization: ["GitHub changes"],
    blockedEnvironment: ["Git status permission error"],
    unknown: ["Current worktree cleanliness"],
  };
}

test("candidate handoff binds request and source while keeping nonexecution causes distinct", async () => {
  const request = exampleRequest();
  const observations = exampleObservations();
  const receipt = await draftReadOnlyReceipt(
    request, request.expectedHead, exampleCatalogPath, observations,
  );
  assert.equal(receipt.kind, "prompt-bites-read-only-example");
  assert.equal(receipt.source.callerObservedHead, request.expectedHead);
  assert.equal(receipt.source.comparison, "caller-reported-match");
  assert.equal(receipt.requestId, request.requestId);
  assert.match(receipt.requestSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(receipt.resolution.contributors.map((item) => item.id), ["alpha", "legacy"]);
  assert.equal(receipt.resolution.warnings.length, 1);
  assert.deepEqual(receipt.reported.notRun, ["Full engineering qualification"]);
  assert.deepEqual(receipt.reported.outsideAuthorization, ["GitHub changes"]);
  assert.deepEqual(receipt.reported.blockedEnvironment, ["Git status permission error"]);
  assert.equal(receipt.evidenceLevel, "caller-reported-not-independently-verified");

  observations.performed.push("Later mutation");
  assert.deepEqual(receipt.reported.performed, ["Catalog read"]);
  const repeated = await draftReadOnlyReceipt(
    request, request.expectedHead, exampleCatalogPath, exampleObservations(),
  );
  assert.deepEqual(receipt, repeated);
});

test("candidate handoff rejects wrong sender catalog identity before expansion", async () => {
  const request = exampleRequest();
  const altered = {
    ...request,
    catalog: { ...request.catalog, revision: "0".repeat(64) },
  };
  await assert.rejects(
    () => draftReadOnlyReceipt(altered, request.expectedHead, exampleCatalogPath, exampleObservations()),
    (error: unknown) => code(error) === "HANDOFF_CATALOG_MISMATCH",
  );
});

test("candidate handoff refuses missing and mismatched source identity", async () => {
  const request = exampleRequest();
  for (const [observed, expectedCode] of [
    ["", "HANDOFF_SOURCE_UNAVAILABLE"],
    ["2".repeat(40), "HANDOFF_SOURCE_MISMATCH"],
  ]) {
    await assert.rejects(
      () => draftReadOnlyReceipt(request, observed as string, exampleCatalogPath, exampleObservations()),
      (error: unknown) => code(error) === expectedCode,
    );
  }
});

test("candidate handoff propagates unknown-token failure without partial result", async () => {
  const request = { ...exampleRequest(), tokens: ["alpha", "missing"] };
  await assert.rejects(
    () => draftReadOnlyReceipt(request, request.expectedHead, exampleCatalogPath, exampleObservations()),
    (error: unknown) => code(error) === "UNKNOWN_TOKEN",
  );
});

test("candidate handoff refuses permission escalation and overlapping action categories", async () => {
  const request = exampleRequest();
  await assert.rejects(
    () => draftReadOnlyReceipt(
      { ...request, permission: "write" as "read-only" },
      request.expectedHead, exampleCatalogPath, exampleObservations(),
    ),
    (error: unknown) => code(error) === "HANDOFF_PERMISSION",
  );
  const duplicate = exampleObservations();
  duplicate.notRun.push("GitHub changes");
  await assert.rejects(
    () => draftReadOnlyReceipt(request, request.expectedHead, exampleCatalogPath, duplicate),
    (error: unknown) => code(error) === "HANDOFF_ACTION_OVERLAP",
  );
});

test("candidate request digest changes with task even when request ID is reused", async () => {
  const request = exampleRequest();
  const first = await draftReadOnlyReceipt(
    request, request.expectedHead, exampleCatalogPath, exampleObservations(),
  );
  const second = await draftReadOnlyReceipt(
    { ...request, task: "Different read-only target inspection." },
    request.expectedHead, exampleCatalogPath, exampleObservations(),
  );
  assert.notEqual(first.requestSha256, second.requestSha256);
});

test("candidate handoff rejects unrecognized request/report fields rather than hashing a partial request", async () => {
  const request = exampleRequest();
  const withExtra = { ...request, extraInstruction: "unsupported" };
  await assert.rejects(
    () => draftReadOnlyReceipt(withExtra, request.expectedHead, exampleCatalogPath, exampleObservations()),
    (error: unknown) => code(error) === "HANDOFF_REQUEST_INVALID",
  );
  const reportWithExtra = { ...exampleObservations(), genericBlocked: ["ambiguous"] };
  await assert.rejects(
    () => draftReadOnlyReceipt(request, request.expectedHead, exampleCatalogPath, reportWithExtra),
    (error: unknown) => code(error) === "HANDOFF_REPORT_INVALID",
  );
});

test("candidate handoff reports unavailable HEAD without laundering historical qualification", async () => {
  const request = exampleRequest();
  const receipt = await draftReadOnlyReceipt(
    request, null, exampleCatalogPath, exampleObservations(),
  );
  assert.equal(receipt.source.expectedHead, request.expectedHead);
  assert.equal(receipt.source.callerObservedHead, null);
  assert.equal(receipt.source.comparison, "unavailable");
  assert.deepEqual(receipt.reported.blockedEnvironment, ["Git status permission error"]);
  assert.deepEqual(receipt.reported.unknown, ["Current worktree cleanliness"]);
  assert.equal(receipt.evidenceLevel, "caller-reported-not-independently-verified");
  assert.deepEqual(receipt.resolution.contributors.map((entry) => entry.id), ["alpha", "legacy"]);
});

test("candidate handoff cannot report unavailable HEAD without disposition and uncertainty", async () => {
  const request = exampleRequest();
  const noReason = exampleObservations();
  noReason.blockedEnvironment = [];
  noReason.notRun = [];
  await assert.rejects(
    () => draftReadOnlyReceipt(request, null, exampleCatalogPath, noReason),
    (error: unknown) => code(error) === "HANDOFF_SOURCE_UNAVAILABLE",
  );
  const noUnknown = exampleObservations();
  noUnknown.unknown = [];
  await assert.rejects(
    () => draftReadOnlyReceipt(request, null, exampleCatalogPath, noUnknown),
    (error: unknown) => code(error) === "HANDOFF_SOURCE_UNAVAILABLE",
  );
});
