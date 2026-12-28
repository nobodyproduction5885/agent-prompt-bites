/** Draft a receipt from a local catalog and caller reports. Never execute its instructions. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseCatalogJson } from "../src/catalog.ts";
import { AppError } from "../src/errors.ts";
import { explainTokens } from "../src/expand.ts";

export interface CandidateReadOnlyRequest {
  requestId: string;
  expectedHead: string;
  catalog: { id: string; version: string; revision: string };
  tokens: string[];
  target: string;
  task: string;
  permission: "read-only";
}

const fields = [
  "performed", "verified", "notRun", "outsideAuthorization", "blockedEnvironment", "unknown",
] as const;
export type CallerReportedObservations = Record<(typeof fields)[number], string[]>;

function exact(value: unknown, keys: readonly string[]): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export async function draftReadOnlyReceipt(
  input: CandidateReadOnlyRequest,
  observed: string | null,
  catalogPath: string,
  observations: CallerReportedObservations,
) {
  const request = structuredClone(input);
  const reported = structuredClone(observations);
  if (!exact(request, ["requestId", "expectedHead", "catalog", "tokens", "target", "task", "permission"])
      || !exact(request.catalog, ["id", "version", "revision"])
      || ![request.requestId, request.target, request.task, request.expectedHead,
            request.catalog.id, request.catalog.version, request.catalog.revision].every(nonempty)
      || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(request.expectedHead)
      || !Array.isArray(request.tokens) || !request.tokens.length
      || !Array.from(request.tokens).every(nonempty)) {
    throw new AppError("HANDOFF_REQUEST_INVALID", "Supply a complete request with a full commit ID.");
  }
  if (request.permission !== "read-only") {
    throw new AppError("HANDOFF_PERMISSION", "Only read-only requests are supported.");
  }
  if (!exact(reported, fields) || fields.some(k =>
      !Array.isArray(reported[k]) || !Array.from(reported[k]).every(nonempty))) {
    throw new AppError("HANDOFF_REPORT_INVALID", "Supply each observation category as an array of strings.");
  }
  const actions = fields.flatMap(k => reported[k]).map(s => s.trim());
  if (actions.length !== new Set(actions).size) {
    throw new AppError("HANDOFF_ACTION_OVERLAP", "Report each observation once.");
  }
  if (observed === null) {
    if (!reported.unknown.length || !(reported.blockedEnvironment.length || reported.notRun.length)) {
      throw new AppError("HANDOFF_SOURCE_UNAVAILABLE", "Record the reason and uncertainty for a missing HEAD.");
    }
  } else if (!nonempty(observed)) {
    throw new AppError("HANDOFF_SOURCE_UNAVAILABLE", "Supply an observed commit ID or null.");
  } else if (observed !== request.expectedHead) {
    throw new AppError("HANDOFF_SOURCE_MISMATCH", "Observed and requested commits differ.");
  }
  const catalog = parseCatalogJson(await readFile(catalogPath, "utf8"));
  const { id, version, revision } = request.catalog;
  if (catalog.id !== id || catalog.version !== version || catalog.revision !== revision) {
    throw new AppError("HANDOFF_CATALOG_MISMATCH", "The supplied catalog differs from the request.");
  }
  const { requestId, expectedHead, tokens, target, task, permission } = request;
  const canonical = { requestId, expectedHead, catalog: { id, version, revision }, tokens, target, task, permission };
  return {
    kind: "prompt-bites-read-only-example",
    requestId,
    requestSha256: createHash("sha256").update(JSON.stringify(canonical)).digest("hex"),
    source: { expectedHead, callerObservedHead: observed,
      comparison: observed === null ? "unavailable" : "caller-reported-match" },
    resolution: explainTokens(catalog, tokens),
    reported,
    evidenceLevel: "caller-reported-not-independently-verified",
  } as const;
}
