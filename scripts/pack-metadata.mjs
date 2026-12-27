/**
 * Normalize npm pack --json's single-tarball metadata.
 * npm <=11 emits [entry]; npm >=12 emits { [packageName]: entry }.
 * Preserve exact package identity and filename; do not accept a generic first
 * object value or another package's tarball in a one-package acceptance run.
 * This is a pure development-only helper, not a published product API.
 */
export function selectPackEntry(raw, expectedName, expectedVersion) {
  if (typeof expectedName !== 'string' || !/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/u.test(expectedName) ||
      typeof expectedVersion !== 'string' || !/^[0-9][a-z0-9.+-]*$/iu.test(expectedVersion)) {
    throw new Error('PACK_EXPECTED_IDENTITY_INVALID');
  }

  let entry;
  if (Array.isArray(raw)) {
    if (raw.length !== 1) throw new Error('PACK_METADATA_SHAPE_INVALID');
    entry = raw[0];
  } else if (raw !== null && typeof raw === 'object' &&
             Object.keys(raw).length === 1 &&
             Object.hasOwn(raw, expectedName)) {
    entry = raw[expectedName];
  } else {
    throw new Error('PACK_METADATA_SHAPE_INVALID');
  }

  const expectedFilename = `${expectedName.replace(/^@/u, '').replace('/', '-')}-${expectedVersion}.tgz`;
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry) ||
      entry.name !== expectedName || entry.version !== expectedVersion ||
      entry.filename !== expectedFilename) {
    throw new Error('PACK_METADATA_IDENTITY_MISMATCH');
  }
  return entry;
}
