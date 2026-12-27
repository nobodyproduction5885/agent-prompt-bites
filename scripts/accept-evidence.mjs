/**
 * Product-specific receipt handoff. The maintainer/Toolkit owns allocation and
 * policy approval of the host's evidence run; this module only refuses unsafe,
 * ambiguous, existing or unallocated output targets. No directory is created.
 */
import { lstat, open, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export class EvidenceTargetError extends Error {
  constructor(code) {
    super(code);
    this.name = "EvidenceTargetError";
    this.code = code;
    this.blocked = true;
  }
}

function inside(candidate, root) {
  const distance = relative(root, candidate);
  return distance === "" || (distance !== ".." && !distance.startsWith(`..${sep}`) && !isAbsolute(distance));
}
function comparable(value) {
  const normalized = resolve(value).replace(/^\\\\\?\\/u, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
async function existingOrNull(path) {
  try { return await lstat(path); } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new EvidenceTargetError("EVIDENCE_INSPECTION_BLOCKED");
  }
}

/**
 * An absent variable means stdout-only (NOT a retained receipt).
 * When specified, the exact result.json must be under a previously allocated,
 * existing run/evidence directory outside source, Desktop, Downloads and TEMP.
 * A preexisting receipt always blocks the next run before packaging begins.
 */
export async function selectEvidencePath(configuredPath, repositoryRoot, excludedRoots = [
  tmpdir(), join(homedir(), "Downloads"), join(homedir(), "Desktop"),
], expectedFilename = "result.json") {
  if (configuredPath === undefined) return null;
  if (typeof configuredPath !== "string" || !configuredPath.trim() ||
      configuredPath.length > 4096 || configuredPath.includes("\0") ||
      !isAbsolute(configuredPath) || basename(configuredPath) !== expectedFilename) {
    throw new EvidenceTargetError("EVIDENCE_TARGET_INVALID");
  }
  const path = resolve(configuredPath);
  const parent = dirname(path);
  const parentInfo = await existingOrNull(parent);
  if (!parentInfo || !parentInfo.isDirectory() || parentInfo.isSymbolicLink()) {
    throw new EvidenceTargetError("EVIDENCE_DIRECTORY_UNAVAILABLE");
  }

  let realParent;
  let realRepo;
  try {
    [realParent, realRepo] = await Promise.all([realpath(parent), realpath(repositoryRoot)]);
  } catch {
    throw new EvidenceTargetError("EVIDENCE_IDENTITY_UNAVAILABLE");
  }
  // Do not follow unreviewed links/junctions in the selected directory ancestry.
  if (comparable(parent) !== comparable(realParent) || inside(realParent, realRepo)) {
    throw new EvidenceTargetError("EVIDENCE_LOCATION_UNSAFE");
  }
  for (const blocked of excludedRoots) {
    const realBlocked = await realpath(blocked).catch((error) => {
      if (error?.code === "ENOENT") return resolve(blocked);
      throw new EvidenceTargetError("EVIDENCE_IDENTITY_UNAVAILABLE");
    });
    if (inside(realParent, realBlocked)) {
      throw new EvidenceTargetError("EVIDENCE_LOCATION_UNSAFE");
    }
  }
  if (await existingOrNull(path)) {
    throw new EvidenceTargetError("EVIDENCE_ALREADY_EXISTS");
  }
  return path;
}

export async function persistEvidenceExclusive(path, report) {
  // No unlink, truncate, rename-over-existing, second attempt or fallback.
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(report, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Retain a single already-produced package archive at the verified selected path. */
export async function persistPackageExclusive(path, bytes) {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}
