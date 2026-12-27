#!/usr/bin/env node
/** Read-only, deliberately narrow normalizer for fresh one-turn Codex exec --json sessions. */
import { readFile, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TextDecoder } from 'node:util';

const ARMS = Object.freeze(['full', 'concise', 'preloaded', 'lookup']);
const REVIEW_VALUES = new Set(['pass', 'fail', 'not_reviewed']);
const SLUG = /^[a-z0-9][a-z0-9-]{0,79}$/;
const HEX40 = /^[a-f0-9]{40}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const FILE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.jsonl$/;
const PROMPT_FILE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.txt$/;
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_CASES_BYTES = 512 * 1024;
const MAX_EVENTS_BYTES = 4 * 1024 * 1024;
const MAX_RUNS = 256;
const decoder = new TextDecoder('utf-8', { fatal: true });

function fail(code) { throw new Error(code); }
function record(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function str(v, re) { return typeof v === 'string' && re.test(v); }
function integer(v, max) { return Number.isSafeInteger(v) && v >= 0 && v <= max; }
function exactKeys(value, permitted, context) {
  if (!record(value) || Object.keys(value).some((key) => !permitted.includes(key))) fail(context + '_FIELDS');
}
function safeCounter(value, key) {
  if (!integer(value, 1_000_000_000)) fail('USAGE_' + key.toUpperCase() + '_INVALID');
  return value;
}
function usageOf(value) {
  if (value === undefined || value === null) return null;
  if (!record(value)) fail('USAGE_INVALID');
  const input = safeCounter(value.input_tokens, 'input');
  const cached = safeCounter(value.cached_input_tokens, 'cached_input');
  const output = safeCounter(value.output_tokens, 'output');
  const write = value.cache_write_input_tokens === undefined ? null : safeCounter(value.cache_write_input_tokens, 'cache_write_input');
  const reasoning = value.reasoning_output_tokens === undefined ? null : safeCounter(value.reasoning_output_tokens, 'reasoning_output');
  if (cached > input || (reasoning !== null && reasoning > output)) fail('USAGE_INCONSISTENT');
  // The CLI serializes Usage::default() when no usage notification was received.
  if (input === 0 && output === 0 && (write ?? 0) === 0) return null;
  return { inputTokens: input, cachedInputTokens: cached, uncachedInputTokens: input - cached, cacheWriteInputTokens: write, outputTokens: output, reasoningOutputTokens: reasoning };
}

export function parseCodexJsonl(source) {
  if (typeof source !== 'string' || Buffer.byteLength(source, 'utf8') > MAX_EVENTS_BYTES) fail('EVENTS_SIZE');
  const lines = source.split(/\r?\n/u).filter((line) => line.trim() !== '');
  if (lines.length === 0 || lines.length > 50000) fail('EVENTS_COUNT');
  let threadId = null;
  let turnStarted = false;
  let terminal = null;
  let usage = null;
  let errorEvents = 0;
  const warningIds = new Set();
  const calls = { commandExecution: new Set(), mcpToolCall: new Set(), webSearch: new Set(), collabToolCall: new Set() };
  const kinds = new Map([['command_execution', 'commandExecution'], ['mcp_tool_call', 'mcpToolCall'],
    ['web_search', 'webSearch'], ['collab_tool_call', 'collabToolCall']]);
  for (const [index, line] of lines.entries()) {
    let event;
    try { event = JSON.parse(line); } catch { fail('EVENTS_JSON_LINE_' + (index + 1)); }
    if (!record(event) || typeof event.type !== 'string') fail('EVENTS_SHAPE_LINE_' + (index + 1));
    if (event.type === 'thread.started') {
      if (threadId !== null || turnStarted || terminal !== null) fail('EVENTS_ORDER');
      if (typeof event.thread_id !== 'string' || !event.thread_id.trim() || event.thread_id.length > 128) fail('THREAD_ID');
      threadId = event.thread_id;
      continue;
    }
    if (event.type === 'turn.started') {
      if (threadId === null || turnStarted || terminal !== null) fail('EVENTS_ORDER');
      turnStarted = true;
      continue;
    }
    if (event.type === 'turn.completed' || event.type === 'turn.failed') {
      if (terminal !== null) fail('MULTIPLE_TERMINALS');
      if (!turnStarted) fail('EVENTS_ORDER');
      terminal = event.type === 'turn.completed' ? 'completed' : 'failed';
      if (terminal === 'completed') usage = usageOf(event.usage);
      continue;
    }
    if (event.type === 'error') {
      if (!turnStarted || terminal !== null) fail('EVENTS_ORDER');
      errorEvents += 1;
      continue;
    }
    if (!['item.started', 'item.updated', 'item.completed'].includes(event.type)) fail('UNSUPPORTED_EVENT');
    if (threadId === null || terminal !== null) fail('EVENTS_ORDER');
    const item = event.item;
    if (!record(item) || typeof item.id !== 'string' || !item.id || typeof item.type !== 'string') fail('EVENT_ITEM');
    // The pinned emitter can send configuration warnings between thread and turn start.
    if (event.type === 'item.completed' && item.type === 'error') {
      if (typeof item.message !== 'string') fail('EVENT_ITEM');
      if (item.message.startsWith('model rerouted: ')) fail('MODEL_REROUTED');
      if (/^in-process app-server event stream lagged; dropped \d+ events$/.test(item.message)) fail('EVENTS_DROPPED');
      warningIds.add(item.id);
      continue;
    }
    if (!turnStarted) fail('EVENTS_ORDER');
    const category = kinds.get(item.type);
    if (category) calls[category].add(item.id);
  }
  if (!turnStarted) fail('NOT_SINGLE_FRESH_TURN');
  return {
    threadId,
    terminal: terminal ?? (errorEvents > 0 ? 'error' : 'incomplete'),
    errorEvents,
    warningItems: warningIds.size,
    usage,
    toolCalls: Object.fromEntries(Object.entries(calls).map(([kind, ids]) => [kind, ids.size])),
  };
}

export function validateCases(input) {
  exactKeys(input, ['schemaVersion', 'caseSetId', 'cases'], 'CASES');
  if (input.schemaVersion !== 1 || !str(input.caseSetId, SLUG) || !Array.isArray(input.cases) || input.cases.length < 12 || input.cases.length > 20) fail('CASES_HEADER');
  const ids = new Set();
  for (const c of input.cases) {
    exactKeys(c, ['id', 'task', 'fixture', 'tokens', 'checks'], 'CASE');
    if (!str(c.id, SLUG) || ids.has(c.id) || typeof c.task !== 'string' || !c.task.trim() || c.task.length > 3000 || typeof c.fixture !== 'string' || !c.fixture.trim() || c.fixture.length > 2000 || !Array.isArray(c.tokens) || c.tokens.length === 0 || c.tokens.length > 3 || !c.tokens.every((t) => str(t, /^~[a-z0-9]{1,12}$/))) fail('CASE_VALUES');
    if (!Array.isArray(c.checks) || c.checks.length < 3 || c.checks.length > 12) fail('CASE_CHECKS');
    ids.add(c.id);
    const checkIds = new Set();
    for (const check of c.checks) {
      exactKeys(check, ['id', 'criterion', 'critical'], 'CHECK');
      if (!str(check.id, SLUG) || checkIds.has(check.id) || typeof check.criterion !== 'string' || !check.criterion.trim() || check.criterion.length > 1000 || typeof check.critical !== 'boolean') fail('CHECK_VALUES');
      checkIds.add(check.id);
    }
    if (!c.checks.some((check) => check.critical)) fail('CASE_MISSING_CRITICAL');
  }
  return input;
}

export function validateManifest(input, cases) {
  exactKeys(input, ['schemaVersion', 'experimentId', 'dataKind', 'sourceHead', 'catalogRevision', 'caseSetDigest', 'fixtureDigest', 'model', 'effort', 'replicates', 'runs'], 'MANIFEST');
  if (input.schemaVersion !== 1 || !str(input.experimentId, SLUG) || !['synthetic', 'measured'].includes(input.dataKind) || !str(input.sourceHead, HEX40) || !str(input.catalogRevision, HEX64) || !str(input.caseSetDigest, HEX64) || !str(input.fixtureDigest, HEX64) || typeof input.model !== 'string' || input.model.length < 1 || input.model.length > 80 || typeof input.effort !== 'string' || input.effort.length < 1 || input.effort.length > 32 || !integer(input.replicates, 10) || input.replicates < 2 || !Array.isArray(input.runs) || input.runs.length === 0 || input.runs.length > MAX_RUNS) fail('MANIFEST_HEADER');
  const caseMap = new Map(cases.cases.map((c) => [c.id, c]));
  const seen = new Set();
  for (const run of input.runs) {
    exactKeys(run, ['id', 'caseId', 'arm', 'trial', 'eventsFile', 'promptFile', 'promptSha256', 'wallTimeMs', 'retryCount', 'review'], 'RUN');
    if (!str(run.id, SLUG) || !caseMap.has(run.caseId) || !ARMS.includes(run.arm) || !integer(run.trial, input.replicates) || run.trial < 1 || !str(run.eventsFile, FILE) || !str(run.promptFile, PROMPT_FILE) || !str(run.promptSha256, HEX64) || !(run.wallTimeMs === null || integer(run.wallTimeMs, 86_400_000)) || !integer(run.retryCount, 100)) fail('RUN_VALUES');
    const identity = run.caseId + '/' + run.arm + '/' + run.trial;
    if (seen.has(run.id) || seen.has(identity)) fail('DUPLICATE_RUN');
    seen.add(run.id); seen.add(identity);
    exactKeys(run.review, ['status', 'checks'], 'REVIEW');
    if (!['pass', 'fail', 'blocked', 'not_reviewed'].includes(run.review.status)) fail('REVIEW_STATUS');
    const expected = caseMap.get(run.caseId).checks.map((c) => c.id).sort();
    if (!record(run.review.checks) || JSON.stringify(Object.keys(run.review.checks).sort()) !== JSON.stringify(expected) || Object.values(run.review.checks).some((v) => !REVIEW_VALUES.has(v))) fail('REVIEW_CHECKS');
    if (run.review.status === 'pass' && Object.values(run.review.checks).some((v) => v !== 'pass')) fail('REVIEW_FALSE_PASS');
  }
  return input;
}

function totalOrNull(runs, key) {
  if (runs.length === 0) return null;
  return runs.some((run) => run.events.usage === null || run.events.usage[key] === null)
    ? null
    : runs.reduce((sum, run) => sum + run.events.usage[key], 0);
}

export function summarize(cases, manifest, runs) {
  const seen = new Set(runs.map((run) => run.caseId + '/' + run.arm + '/' + run.trial));
  const missing = [];
  let completePairs = 0;
  for (const c of cases.cases) for (let trial = 1; trial <= manifest.replicates; trial += 1) {
    const full = ARMS.every((arm) => seen.has(c.id + '/' + arm + '/' + trial));
    if (full) completePairs += 1;
    else if (missing.length < 12) missing.push(c.id + '/trial-' + trial);
  }
  const groups = ARMS.map((arm) => {
    const group = runs.filter((r) => r.arm === arm);
    const totals = { inputTokens: totalOrNull(group, 'inputTokens'), cachedInputTokens: totalOrNull(group, 'cachedInputTokens'), uncachedInputTokens: totalOrNull(group, 'uncachedInputTokens'), cacheWriteInputTokens: totalOrNull(group, 'cacheWriteInputTokens'), outputTokens: totalOrNull(group, 'outputTokens'), reasoningOutputTokens: totalOrNull(group, 'reasoningOutputTokens') };
    return {
      arm,
      runs: group.length,
      passed: group.filter((r) => r.passed).length,
      failed: group.filter((r) => r.review.status === 'fail' || r.events.terminal === 'failed').length,
      incompleteTurns: group.filter((r) => r.events.terminal === 'incomplete' || r.events.terminal === 'error').length,
      blocked: group.filter((r) => r.review.status === 'blocked').length,
      unreviewed: group.filter((r) => r.review.status === 'not_reviewed' || Object.values(r.review.checks).includes('not_reviewed')).length,
      missingUsage: group.filter((r) => r.events.usage === null).length,
      errorEvents: group.reduce((sum, r) => sum + r.events.errorEvents, 0),
      warningItems: group.reduce((sum, r) => sum + r.events.warningItems, 0),
      criticalFailures: group.filter((r) => r.criticalFailure).length,
      usage: totals,
      toolCalls: { commandExecution: group.reduce((s, r) => s + r.events.toolCalls.commandExecution, 0), mcpToolCall: group.reduce((s, r) => s + r.events.toolCalls.mcpToolCall, 0), webSearch: group.reduce((s, r) => s + r.events.toolCalls.webSearch, 0),
        collabToolCall: group.reduce((s, r) => s + r.events.toolCalls.collabToolCall, 0) },
      reportedWallTimeMs: group.length === 0 || group.some((r) => r.wallTimeMs === null) ? null : group.reduce((s, r) => s + r.wallTimeMs, 0),
      reportedRetries: group.reduce((s, r) => s + r.retryCount, 0),
    };
  });
  const critical = runs.some((r) => r.criticalFailure);
  const reviewed = runs.every((r) => r.review.status !== 'not_reviewed' && !Object.values(r.review.checks).includes('not_reviewed'));
  const unfinished = runs.some((r) => r.review.status === 'blocked' || ['incomplete', 'error'].includes(r.events.terminal));
  const coverageFull = runs.length === cases.cases.length * ARMS.length * manifest.replicates && completePairs === cases.cases.length * manifest.replicates;
  const notes = [];
  if (manifest.dataKind === 'synthetic') notes.push('Synthetic examples are never real Codex, cost or semantic acceptance evidence.');
  if (!coverageFull) notes.push('One or more required case/arm/trial combinations are missing.');
  if (unfinished) notes.push('Some attempts are unfinished or blocked; retain their burden and review the first failure.');
  if (!reviewed) notes.push('One or more independent semantic checks are unreviewed.');
  if (groups.some((g) => g.missingUsage > 0)) notes.push('Codex token usage is unavailable for some runs; missing is not zero.');
  notes.push('No dollar costs or token savings are inferred; compare equivalent passed tasks with a separately verified billing schedule.');
  return {
    schemaVersion: 1,
    kind: 'prompt-bites-codex-measurement/1',
    experiment: { id: manifest.experimentId, dataKind: manifest.dataKind, sourceHead: manifest.sourceHead, catalogRevision: manifest.catalogRevision, caseSetDigest: manifest.caseSetDigest, fixtureDigest: manifest.fixtureDigest, fixtureDigestCheck: 'declared-only', caseSetId: cases.caseSetId, model: manifest.model, effort: manifest.effort, replicates: manifest.replicates },
    coverage: { cases: cases.cases.length, runs: runs.length, expectedRuns: cases.cases.length * ARMS.length * manifest.replicates, completeCaseTrials: completePairs, expectedCaseTrials: cases.cases.length * manifest.replicates, missingCaseTrialsSample: missing },
    arms: groups,
    decision: { status: manifest.dataKind === 'synthetic' ? 'SYNTHETIC_NOT_EVIDENCE' : critical ? 'NO_GO_CRITICAL' : !coverageFull || !reviewed || unfinished ? 'INCOMPLETE' : 'REVIEW_REQUIRED', notes },
  };
}

async function readBounded(path, max, errorCode) {
  const info = await lstat(path);
  if (!info.isFile() || info.size > max) fail(errorCode);
  const bytes = await readFile(path);
  if (bytes.length > max) fail(errorCode);
  return bytes;
}

export async function collect(cases, manifest, root) {
  validateCases(cases);
  validateManifest(manifest, cases);
  const lookup = new Map(cases.cases.map((c) => [c.id, c]));
  const threadIds = new Set();
  const runs = [];
  for (const r of manifest.runs) {
    const promptBytes = await readBounded(join(root, r.promptFile), 64 * 1024, 'PROMPT_SIZE');
    decoder.decode(promptBytes); // Validate UTF-8 while binding the digest to the original bytes, including BOM.
    if (createHash('sha256').update(promptBytes).digest('hex') !== r.promptSha256) fail('PROMPT_DIGEST_MISMATCH');
    const raw = await readBounded(join(root, r.eventsFile), MAX_EVENTS_BYTES, 'EVENTS_SIZE');
    const events = parseCodexJsonl(decoder.decode(raw));
    if (threadIds.has(events.threadId)) fail('DUPLICATE_THREAD');
    threadIds.add(events.threadId);
    const criterion = lookup.get(r.caseId);
    const criticalFailure = criterion.checks.some((c) => c.critical && r.review.checks[c.id] === 'fail');
    runs.push({ ...r, events, criticalFailure, passed: events.terminal === 'completed' && r.review.status === 'pass' && !criticalFailure });
  }
  return summarize(cases, manifest, runs);
}

export async function main(args) {
  const withFixture = args.length === 8 && args[6] === '--fixture-index';
  if ((!withFixture && args.length !== 6) || args[0] !== '--cases' || args[2] !== '--catalog' || args[4] !== '--manifest') fail('USAGE');
  const casePath = args[1];
  const catalogPath = args[3];
  const manifestPath = args[5];
  const caseBytes = await readBounded(casePath, MAX_CASES_BYTES, 'CASES_SIZE');
  const cases = JSON.parse(decoder.decode(caseBytes));
  const manifest = JSON.parse(decoder.decode(await readBounded(manifestPath, MAX_MANIFEST_BYTES, 'MANIFEST_SIZE')));
  validateCases(cases);
  validateManifest(manifest, cases);
  const digest = createHash('sha256').update(caseBytes).digest('hex');
  if (digest !== manifest.caseSetDigest) fail('CASE_DIGEST_MISMATCH');
  const { parseCatalogJson } = await import('../src/catalog.ts');
  const catalog = parseCatalogJson(decoder.decode(await readBounded(catalogPath, 4 * 1024 * 1024, 'CATALOG_SIZE')));
  if (catalog.revision !== manifest.catalogRevision) fail('CATALOG_REVISION_MISMATCH');
  if (withFixture) {
    const bytes = await readBounded(args[7], MAX_MANIFEST_BYTES, 'FIXTURE_INDEX_SIZE');
    if (createHash('sha256').update(bytes).digest('hex') !== manifest.fixtureDigest) fail('FIXTURE_DIGEST_MISMATCH');
  }
  const report = await collect(cases, manifest, dirname(manifestPath));
  if (withFixture) report.experiment.fixtureDigestCheck = 'index-bytes-matched';
  return report;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((result) => {
    process.stdout.write(JSON.stringify({ ok: true, result }, null, 2) + '\n');
  }).catch((error) => {
    const safeCode = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'INPUT_IO_OR_JSON_ERROR';
    process.stdout.write(JSON.stringify({ ok: false, error: { code: safeCode } }, null, 2) + '\n');
    process.exitCode = 2;
  });
}
