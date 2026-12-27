import { Buffer } from "node:buffer";
import { AppError } from "./errors.ts";
import type { Catalog, ExplanationResult, ExpansionResult, PromptBite } from "./types.ts";

export const MAX_INPUT_TOKENS = 64;
export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const tokenPattern = /^[a-z0-9~][a-z0-9._:~-]{0,63}$/;

function indexCatalog(catalog: Catalog): { byId: Map<string, PromptBite>; byToken: Map<string, PromptBite> } {
  const byId = new Map<string, PromptBite>();
  const byToken = new Map<string, PromptBite>();
  for (const entry of catalog.entries) {
    byId.set(entry.id, entry);
    for (const token of entry.tokens) byToken.set(token, entry);
  }
  return { byId, byToken };
}

function validateInputToken(token: string, index: number): string {
  if (!tokenPattern.test(token)) {
    throw new AppError("TOKEN_FORMAT", `Input token ${index + 1} has invalid format.`, { token });
  }
  return token;
}

function resolve(catalog: Catalog, tokens: string[]): { selected: PromptBite[]; contributors: ExpansionResult["contributors"]; warnings: string[] } {
  if (tokens.length === 0 || tokens.length > MAX_INPUT_TOKENS) {
    throw new AppError("TOKEN_COUNT", `Provide 1-${MAX_INPUT_TOKENS} tokens.`);
  }
  const { byId, byToken } = indexCatalog(catalog);
  const selected: PromptBite[] = [];
  const contributors: ExpansionResult["contributors"] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();

  tokens.forEach((raw, index) => {
    const token = validateInputToken(raw, index);
    const entry = byToken.get(token);
    if (!entry) throw new AppError("UNKNOWN_TOKEN", `Unknown prompt-bite token: ${token}.`, { token });
    if (entry.status === "disabled") throw new AppError("DISABLED_BITE", `Prompt bite ${entry.id} is disabled.`, { token, id: entry.id });
    if (seen.has(entry.id)) throw new AppError("DUPLICATE_BITE", `Prompt bite ${entry.id} was selected more than once.`, { id: entry.id });
    seen.add(entry.id);
    selected.push(entry);
    contributors.push({ inputToken: token, id: entry.id, version: entry.version, status: entry.status });
    if (entry.status === "deprecated") warnings.push(`Prompt bite ${entry.id} is deprecated.`);
  });

  for (let left = 0; left < selected.length; left += 1) {
    for (let right = left + 1; right < selected.length; right += 1) {
      const a = selected[left] as PromptBite;
      const b = selected[right] as PromptBite;
      if (a.conflicts.includes(b.id) || b.conflicts.includes(a.id)) {
        throw new AppError("BITE_CONFLICT", `Prompt bites ${a.id} and ${b.id} conflict.`, { ids: [a.id, b.id] });
      }
      if (!byId.has(a.id) || !byId.has(b.id)) throw new AppError("INTERNAL", "Resolved bite disappeared from catalog index.");
    }
  }

  return { selected, contributors, warnings };
}

function catalogIdentity(catalog: Catalog): ExpansionResult["catalog"] {
  return { id: catalog.id, version: catalog.version, revision: catalog.revision };
}

export function expandTokens(catalog: Catalog, tokens: string[]): ExpansionResult {
  const { selected, contributors, warnings } = resolve(catalog, tokens);
  const expansion = selected.map((entry) => entry.expansion).join("\n\n");
  const bytes = Buffer.byteLength(expansion, "utf8");
  if (bytes > MAX_OUTPUT_BYTES) throw new AppError("OUTPUT_LIMIT", `Expansion exceeds ${MAX_OUTPUT_BYTES} bytes.`, { bytes });
  return { catalog: catalogIdentity(catalog), inputs: [...tokens], contributors, warnings, expansion };
}

export function explainTokens(catalog: Catalog, tokens: string[]): ExplanationResult {
  const { selected, contributors, warnings } = resolve(catalog, tokens);
  const expansion = selected.map((entry) => entry.expansion).join("\n\n");
  return {
    catalog: catalogIdentity(catalog),
    inputs: [...tokens],
    contributors,
    warnings,
    composition: { delimiter: "\n\n", expansionBytes: Buffer.byteLength(expansion, "utf8") },
  };
}

export function findById(catalog: Catalog, id: string): PromptBite {
  const entry = catalog.entries.find((candidate) => candidate.id === id);
  if (!entry) throw new AppError("UNKNOWN_BITE", `Unknown prompt-bite id: ${id}.`, { id });
  return entry;
}

export function findByToken(catalog: Catalog, token: string): PromptBite {
  validateInputToken(token, 0);
  const entry = catalog.entries.find((candidate) => candidate.tokens.includes(token));
  if (!entry) throw new AppError("UNKNOWN_TOKEN", `Unknown prompt-bite token: ${token}.`, { token });
  return entry;
}
