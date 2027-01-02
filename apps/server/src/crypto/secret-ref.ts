import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export class SecretRefError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretRefError';
  }
}

export interface SecretRefOptions {
  /** Directories the secret must not live in (for example the database data directory). */
  forbiddenDirs?: readonly string[];
}

/** True if `child` is `dir` or inside it (both already resolved). */
export function isInside(child: string, dir: string): boolean {
  const rel = relative(dir, child);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function realOrResolved(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export interface SecretStat {
  mode: number;
  uid: number;
  isFile(): boolean;
}

/**
 * The checks on an opened secret file (exported for tests). Refuses (SecretRefError):
 *  - anything but a regular file;
 *  - a file with any world permission bit, or group-writable (mode & 0o027 other than group-read);
 *  - a file owned by someone other than the process user or root (another user could rewrite it).
 */
export function assertSecretFileStat(st: SecretStat, processUid: number | undefined): void {
  if (!st.isFile()) throw new SecretRefError('secret reference is not a regular file');
  if ((st.mode & 0o007) !== 0) throw new SecretRefError('secret file is accessible to other users (mode has world bits); chmod 0400 or 0440');
  if ((st.mode & 0o020) !== 0) throw new SecretRefError('secret file is group-writable; chmod 0400 or 0440');
  if (processUid !== undefined && st.uid !== processUid && st.uid !== 0) {
    throw new SecretRefError('secret file must be owned by the server user or root');
  }
}

/**
 * Read a secret by reference. Only `file:/absolute/path` is supported in v0.1. The path is resolved (symlinks
 * followed) once, checked against the forbidden directories, then opened with O_NOFOLLOW; mode, owner and type are
 * checked with fstat on that same descriptor and the value is read from it, so a swap after the check cannot
 * substitute another file. The value is returned to the caller only; errors never contain it.
 */
export function readSecretRef(ref: string, opts: SecretRefOptions = {}): Buffer {
  const m = /^file:(\/.*)$/.exec(ref.trim());
  if (!m?.[1]) throw new SecretRefError('secret reference must be file:/absolute/path');
  let real: string;
  try {
    real = realpathSync(m[1]);
  } catch {
    throw new SecretRefError('secret reference does not resolve to a readable file');
  }
  for (const d of opts.forbiddenDirs ?? []) {
    if (d && isInside(real, realOrResolved(d))) {
      throw new SecretRefError('secret file is inside a forbidden directory (for example the database volume)');
    }
  }
  let fd: number;
  try {
    // O_NONBLOCK: opening a FIFO must not hang startup; it is refused by the type check below.
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY);
  } catch {
    throw new SecretRefError('secret reference does not resolve to a readable file');
  }
  try {
    assertSecretFileStat(fstatSync(fd), process.getuid?.());
    try {
      return readFileSync(fd);
    } catch {
      throw new SecretRefError('secret file could not be read');
    }
  } finally {
    closeSync(fd);
  }
}
