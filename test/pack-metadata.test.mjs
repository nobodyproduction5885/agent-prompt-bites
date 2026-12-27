import assert from 'node:assert/strict';
import test from 'node:test';
import { selectPackEntry } from '../scripts/pack-metadata.mjs';

const name = '@nobodyworld/agent-prompt-bites';
const version = '0.1.0';
const entry = {
  id: `${name}@${version}`,
  name,
  version,
  filename: 'nobodyworld-agent-prompt-bites-0.1.0.tgz',
  files: [{ path: 'dist/cli.js', size: 100 }],
};

test('npm 11 single-element array pack JSON is accepted', () => {
  assert.deepEqual(selectPackEntry([entry], name, version), entry);
});

test('npm 12 name-keyed single-object pack JSON is accepted', () => {
  assert.deepEqual(selectPackEntry({ [name]: entry }, name, version), entry);
});

test('unexpected pack cardinality or package key fails closed', () => {
  for (const raw of [
    [],
    [entry, entry],
    {},
    { 'different-package': entry },
    { [name]: entry, extra: entry },
    null,
    'unexpected',
  ]) {
    assert.throws(() => selectPackEntry(raw, name, version), /PACK_METADATA_SHAPE_INVALID/);
  }
});

test('mismatched package identity, version or archive filename fails closed', () => {
  for (const altered of [
    { ...entry, name: 'different-package' },
    { ...entry, version: '0.1.1' },
    { ...entry, filename: '../escape.tgz' },
    { ...entry, filename: '/tmp/escape.tgz' },
    { ...entry, filename: 'other-product-0.1.0.tgz' },
    { ...entry, filename: null },
    {},
  ]) {
    assert.throws(
      () => selectPackEntry({ [name]: altered }, name, version),
      /PACK_METADATA_IDENTITY_MISMATCH/,
    );
  }
});

test('expected package identity must be well-formed', () => {
  assert.throws(() => selectPackEntry([entry], '../invalid', version), /PACK_EXPECTED_IDENTITY_INVALID/);
  assert.throws(() => selectPackEntry([entry], name, '../bad'), /PACK_EXPECTED_IDENTITY_INVALID/);
});
