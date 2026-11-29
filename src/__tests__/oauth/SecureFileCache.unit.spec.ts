import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	prepareCacheDir,
	readSecureFile,
	writeSecureFile,
} from '../../oauth/lib/SecureFileCache'

const skipOnWindows = process.platform === 'win32'
let tmpDirs: string[] = []

afterEach(() => {
	vi.restoreAllMocks()
	for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true })
	tmpDirs = []
})

function makeTmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sfc-'))
	fs.chmodSync(dir, 0o700)
	tmpDirs.push(dir)
	return fs.realpathSync(dir)
}

describe.skipIf(skipOnWindows)('SecureFileCache', () => {
	it('rejects a cache dir under a non-sticky group/other-writable parent', () => {
		const parent = makeTmpDir()
		fs.chmodSync(parent, 0o777)
		const res = prepareCacheDir(path.join(parent, 'cache'))
		expect(res.safe).toBe(false)
	})

	it('accepts a cache dir under a sticky world-writable parent', () => {
		const parent = makeTmpDir()
		fs.chmodSync(parent, 0o1777)
		expect(prepareCacheDir(path.join(parent, 'cache')).safe).toBe(true)
	})

	it('rejects a FIFO at the cache file name without blocking', () => {
		const dir = makeTmpDir()
		const fifo = path.join(dir, 'token')
		execFileSync('mkfifo', [fifo])
		const res = readSecureFile(fifo)
		expect(res).toEqual({ ok: false, reason: 'it is not a regular file' })
	})

	it('writes a name at the 255-byte component limit', () => {
		const dir = makeTmpDir()
		const name = 'x'.repeat(250)
		writeSecureFile(dir, name, 'data')
		expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe('data')
	})

	it('removes the temp file when the write fails', () => {
		const dir = makeTmpDir()
		vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {
			throw new Error('ENOSPC')
		})
		expect(() => writeSecureFile(dir, 'token', 'data')).toThrow('ENOSPC')
		expect(fs.readdirSync(dir)).toEqual([])
	})

	it('refuses a group/other-accessible file without unlinking a fresh replacement (race)', () => {
		const dir = makeTmpDir()
		const file = path.join(dir, 'token')
		fs.writeFileSync(file, 'stale')
		fs.chmodSync(file, 0o644)
		const realFstat = fs.fstatSync
		vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => {
			const stat = realFstat(fd)
			// Another worker atomically replaces the exposed file after our fstat.
			writeSecureFile(dir, 'token', 'fresh')
			return stat
		}) as typeof fs.fstatSync)
		const read = readSecureFile(file)
		expect(read.ok).toBe(false)
		vi.restoreAllMocks()
		expect(fs.readFileSync(file, 'utf8')).toBe('fresh')
		expect(fs.statSync(file).mode & 0o077).toBe(0)
	})
})
