import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parseCodexJsonl, validateCases } from '../scripts/measure-codex.mjs';

const start = [
  { type: 'thread.started', thread_id: 'fictional-thread' },
  { type: 'turn.started' },
];
function parse(...events) {
  return parseCodexJsonl([...start, ...events].map(event => JSON.stringify(event)).join('\r\n'));
}
function complete(input, cached, output) {
  return { type: 'turn.completed', usage: {
    input_tokens: input, cached_input_tokens: cached, output_tokens: output,
  } };
}

test('the public case set validates and duplicate identities are rejected', async () => {
  const cases = JSON.parse(await readFile(new URL('../benchmarks/cases.v1.json', import.meta.url), 'utf8'));
  validateCases(cases);
  cases.cases[1].id = cases.cases[0].id;
  assert.throws(() => validateCases(cases), /CASE_VALUES/);
});

test('a tool call counts once across updates and prompt text stays out of the summary', () => {
  const item = { id: 'example', type: 'mcp_tool_call', arguments: 'fictional-prompt' };
  const result = parse({type: 'item.started', item}, {type: 'item.completed', item}, complete(15, 7, 4));
  assert.equal(result.terminal, 'completed');
  assert.equal(result.toolCalls.mcpToolCall, 1);
  assert.equal(result.usage.uncachedInputTokens, 8);
  assert.equal(result.usage.outputTokens, 4);
  assert.doesNotMatch(JSON.stringify(result), /fictional-prompt/);
});

test('missing usage stays unknown and an unfinished run remains incomplete', () => {
  assert.equal(parse(complete(0, 0, 0)).usage, null);
  assert.equal(parse().terminal, 'incomplete');
  assert.equal(parse({type: 'turn.failed'}).terminal, 'failed');
});

test('inconsistent totals and duplicate terminal events are rejected', () => {
  assert.throws(() => parse(complete(2, 3, 1)), /USAGE_INCONSISTENT/);
  assert.throws(() => parse(complete(2, 1, 1), complete(2, 1, 1)), /MULTIPLE_TERMINALS/);
});
