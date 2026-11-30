import { createHash, randomUUID } from 'crypto'
import fs from 'fs'
import path from 'path'

/**
 * File system helpers for the OAuth token disk cache. They keep cached bearer
 * tokens away from other local users, see #925:
 *
 * - the cache directory must be a directory owned by the current user, with
 *   no group or other access (a symlink is resolved and its target checked);
 * - files are written to an exclusive temp file and renamed into place, so a
 *   symlink planted at the target name is replaced, never followed;
 * - files are opened with O_NOFOLLOW and checked with fstat before use.
 *
 * The uid and mode checks are POSIX-only. On Windows, Node ignores mode bits
 * and O_NOFOLLOW is not available; there the directory's ACL protects it.
 */

const isPosix = process.platform !== 'win32'
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0
const O_NONBLOCK = isPosix ? (fs.constants.O_NONBLOCK ?? 0) : 0
const GROUP_OTHER = 0o077
const GROUP_OTHER_WRITE = 0o022
const STICKY = 0o1000

const currentUid = () =>
	isPosix && typeof process.getuid === 'function' ? process.getuid() : undefined

export type CacheDirCheck =
	| { safe: true; dir: string }
	| { safe: false; reason: string }

/**
 * Create the cache directory if it is missing, then check that only the
 * current user can reach it. Returns the resolved directory to use.
 */
export function prepareCacheDir(dir: string): CacheDirCheck {
	if (!fs.existsSync(dir)) {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
	}
	// Resolve a symlinked cache dir (e.g. a dotfiles link) and check its target.
	// Using the resolved path from here on means swapping the link later has no
	// effect on where tokens are written.
	const resolved = fs.realpathSync(dir)
	const stat = fs.lstatSync(resolved)
	if (!stat.isDirectory()) {
		return { safe: false, reason: 'it is not a directory' }
	}
	if (!isPosix) {
		return { safe: true, dir: resolved }
	}
	const uid = currentUid()
	if (uid !== undefined && stat.uid !== uid) {
		return {
			safe: false,
			reason: `it is owned by uid ${stat.uid}, not the current user (uid ${uid})`,
		}
	}
	// Every ancestor must be impossible for another user to rename or replace:
	// owned by root or the current user, and not group/other-writable unless
	// sticky (like /tmp). Otherwise a later operation on the saved path could
	// be redirected into a directory nobody checked.
	for (
		let parent = path.dirname(resolved), child = resolved;
		parent !== child;
		child = parent, parent = path.dirname(parent)
	) {
		const p = fs.lstatSync(parent)
		if (uid !== undefined && p.uid !== 0 && p.uid !== uid) {
			return {
				safe: false,
				reason: `its parent ${parent} is owned by uid ${p.uid}, so another user could replace it`,
			}
		}
		if (p.mode & GROUP_OTHER_WRITE && !(p.mode & STICKY)) {
			return {
				safe: false,
				reason: `its parent ${parent} is group/other-writable without the sticky bit, so another user could replace it`,
			}
		}
	}
	if (stat.mode & GROUP_OTHER) {
		// Created by an older SDK version or another tool with a wider mode.
		// Strip group/other bits only; never widen the user's own bits.
		try {
			fs.chmodSync(resolved, stat.mode & 0o777 & ~GROUP_OTHER)
		} catch {
			/* checked below */
		}
		const after = fs.lstatSync(resolved).mode
		if (after & GROUP_OTHER) {
			return {
				safe: false,
				reason: `its mode ${(after & 0o777).toString(
					8
				)} gives group/other access and could not be tightened`,
			}
		}
	}
	return { safe: true, dir: resolved }
}

/**
 * Write `data` to `dir/name` with mode 0600 without following a symlink or
 * reusing a file another user prepared: write to an exclusive temp file, then
 * rename it over the target. rename replaces a link instead of following it.
 */
export function writeSecureFile(dir: string, name: string, data: string) {
	const target = path.join(dir, name)
	// A short name independent of `name`, so a long target name that fits the
	// file system's component limit cannot overflow it once decorated.
	const tmp = path.join(dir, `.${randomUUID()}.tmp`)
	const fd = fs.openSync(
		tmp,
		fs.constants.O_WRONLY |
			fs.constants.O_CREAT |
			fs.constants.O_EXCL |
			O_NOFOLLOW,
		0o600
	)
	try {
		try {
			fs.writeFileSync(fd, data)
		} finally {
			fs.closeSync(fd)
		}
		fs.renameSync(tmp, target)
	} catch (e) {
		// Never leave partial token data behind after a write, close or rename failure.
		try {
			fs.unlinkSync(tmp)
		} catch {
			/* ignore */
		}
		throw e
	}
}

export type SecureRead =
	| { ok: true; data: string; ino: number }
	| { ok: false; reason: string }

/**
 * Read a cache file only if it is a regular file owned by the current user.
 * A symlink is refused (O_NOFOLLOW). An own file with group/other bits, as
 * written by older SDK versions, is refused: its token may have been copied
 * or replaced while it was exposed. It is not deleted here (another worker may
 * have replaced it since); it stays on disk until the next successful secure
 * write replaces it.
 */
export function readSecureFile(file: string): SecureRead {
	let fd: number
	try {
		// O_NONBLOCK: a planted FIFO opens immediately (and is rejected by the
		// fstat check below) instead of blocking the event loop for a writer.
		fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code
		return {
			ok: false,
			reason:
				code === 'ELOOP' || code === 'EMLINK'
					? 'it is a symbolic link'
					: `it could not be opened (${code})`,
		}
	}
	try {
		const stat = fs.fstatSync(fd)
		if (!stat.isFile()) {
			return { ok: false, reason: 'it is not a regular file' }
		}
		if (isPosix) {
			const uid = currentUid()
			if (uid !== undefined && stat.uid !== uid) {
				return {
					ok: false,
					reason: `it is owned by uid ${stat.uid}, not the current user (uid ${uid})`,
				}
			}
			if (stat.mode & GROUP_OTHER) {
				// Tightening the mode cannot undo what already happened: if it was
				// writable, another user may have planted their token; if readable,
				// they may have copied ours. Refuse it so a fresh token is fetched.
				// Do not unlink it by pathname: another worker may already have
				// replaced it with a fresh private token since our fstat. The next
				// secure write replaces it atomically.
				return {
					ok: false,
					reason: `its mode ${(stat.mode & 0o777).toString(
						8
					)} gave group/other access, so it was not used`,
				}
			}
		}
		return { ok: true, data: fs.readFileSync(fd, 'utf8'), ino: stat.ino }
	} finally {
		fs.closeSync(fd)
	}
}

/**
 * Makes a value safe for use in a cache file name on Linux, macOS and
 * Windows: no path separators, no reserved characters. Values that are
 * already safe and short are kept unchanged, so files written by earlier SDK
 * versions are still found. Others are replaced by a readable prefix plus a
 * hash, which keeps the whole file name well under the 255-byte limit.
 */
export const fileNamePart = (value: string): string => {
	const MAX = 64
	if (/^[A-Za-z0-9._-]*$/.test(value) && value.length <= MAX) {
		return value
	}
	const hash = createHash('sha256').update(value).digest('hex')
	// The full 64-char digest makes every encoded value longer than MAX, so
	// it can never equal a value that was passed through unchanged.
	const prefix = value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32)
	return `${prefix}-${hash}`
}

/** True if `file` is a symbolic link (dangling or not). */
export function isSymlink(file: string) {
	try {
		return fs.lstatSync(file).isSymbolicLink()
	} catch {
		return false
	}
}
