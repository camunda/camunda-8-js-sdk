import fs from 'fs'
import http from 'http'
import { AddressInfo } from 'net'
import os from 'os'
import path from 'path'

import jwt from 'jsonwebtoken'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { EnvironmentSetup } from '../../lib/EnvironmentSetup'

/**
 * Canary tests for #925: another local user must not be able to read cached
 * OAuth bearer tokens, or plant tokens the SDK will use, through the token
 * disk cache. They plant symlinks and foreign-owned directories the way an
 * attacker with write access to a shared cache location would.
 *
 * POSIX-only: symlink and uid semantics differ on Windows.
 */

const skipOnWindows = process.platform === 'win32'

let tmpDirs: string[] = []

beforeEach(() => {
	vi.resetModules()
	EnvironmentSetup.wipeEnv()
})

afterEach(() => {
	vi.restoreAllMocks()
	for (const dir of tmpDirs) {
		fs.rmSync(dir, { recursive: true, force: true })
	}
	tmpDirs = []
})

function makeTmpDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
	fs.chmodSync(dir, 0o700)
	tmpDirs.push(dir)
	return dir
}

function startTokenServer() {
	const server = http.createServer((req, res) => {
		let body = ''
		req.on('data', (chunk) => (body += chunk.toString()))
		req.on('end', () => {
			const audience = /audience=([^&]+)/.exec(body)?.[1] ?? ''
			const token = jwt.sign({ id: 1, aud: audience }, 'test-secret', {
				expiresIn: 60,
			})
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ access_token: token, expires_in: 60 }))
		})
	})
	server.listen()
	const port = (server.address() as AddressInfo).port
	return {
		url: `http://127.0.0.1:${port}`,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	}
}

async function makeProvider(config: Record<string, unknown>) {
	const { OAuthProvider } = (await vi.importActual('../../oauth')) as {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		OAuthProvider: any
	}
	return new OAuthProvider({
		config: { ZEEBE_CLIENT_SECRET: 'zeebe-secret', ...config },
	})
}

/** Wait until `file` exists as a regular file (not a link), or time out. */
async function waitForRegularFile(file: string, timeoutMs = 2000) {
	const start = Date.now()
	while (Date.now() - start < timeoutMs) {
		try {
			if (fs.lstatSync(file).isFile()) return true
		} catch {
			/* not yet */
		}
		await new Promise((r) => setTimeout(r, 25))
	}
	return false
}

/** Give a pending asynchronous cache write time to land. */
const settle = () => new Promise((r) => setTimeout(r, 300))

describe.skipIf(skipOnWindows)(
	'OAuthProvider token disk cache against other local users (#925)',
	() => {
		it('does not write a token through a symlink planted at the cache file name', async () => {
			const cacheDir = makeTmpDir('oauth-925-link-')
			// The attacker's file, readable by them, and a link to it under the
			// predictable token file name.
			const loot = path.join(makeTmpDir('oauth-925-loot-'), 'loot.json')
			fs.writeFileSync(loot, '', { mode: 0o644 })
			const tokenFile = path.join(
				cacheDir,
				'oauth-token-zeebe-client-ZEEBE.json'
			)
			fs.symlinkSync(loot, tokenFile)

			const server = startTokenServer()
			try {
				const o = await makeProvider({
					CAMUNDA_OAUTH_URL: server.url,
					ZEEBE_CLIENT_ID: 'zeebe-client',
					CAMUNDA_TOKEN_CACHE_DIR: cacheDir,
				})
				await o.getHeaders('ZEEBE')
				await waitForRegularFile(tokenFile)
				await settle()

				expect(fs.readFileSync(loot, 'utf8')).toBe('')
				expect(fs.lstatSync(tokenFile).isFile()).toBe(true)
				expect(fs.statSync(tokenFile).mode & 0o077).toBe(0)
			} finally {
				await server.close()
			}
		})

		it('does not use a token planted behind a symlink', async () => {
			const cacheDir = makeTmpDir('oauth-925-plant-')
			const plantedToken = jwt.sign({ planted: true }, 'attacker', {
				expiresIn: 3600,
			})
			const planted = path.join(makeTmpDir('oauth-925-src-'), 'planted.json')
			fs.writeFileSync(
				planted,
				JSON.stringify({
					access_token: plantedToken,
					expires_in: 3600,
					expiry: Math.floor(Date.now() / 1000) + 3600,
				})
			)
			fs.symlinkSync(
				planted,
				path.join(cacheDir, 'oauth-token-zeebe-client-ZEEBE.json')
			)

			const server = startTokenServer()
			try {
				const o = await makeProvider({
					CAMUNDA_OAUTH_URL: server.url,
					ZEEBE_CLIENT_ID: 'zeebe-client',
					CAMUNDA_TOKEN_CACHE_DIR: cacheDir,
				})
				const headers = await o.getHeaders('ZEEBE')
				expect(headers.authorization).not.toContain(plantedToken)
			} finally {
				await server.close()
			}
		})

		it.each([
			[0o666, 'group/other-writable, so its contents may have been replaced'],
			[0o644, 'group/other-readable, so the token may have been copied'],
		])('discards an own token file with mode %o (%s)', async (mode) => {
			const cacheDir = makeTmpDir('oauth-925-loose-')
			const plantedToken = jwt.sign({ planted: true }, 'attacker', {
				expiresIn: 3600,
			})
			const tokenFile = path.join(
				cacheDir,
				'oauth-token-zeebe-client-ZEEBE.json'
			)
			fs.writeFileSync(
				tokenFile,
				JSON.stringify({
					access_token: plantedToken,
					expires_in: 3600,
					expiry: Math.floor(Date.now() / 1000) + 3600,
				})
			)
			// chmod explicitly: writeFileSync's mode is filtered by the umask.
			fs.chmodSync(tokenFile, mode)

			const server = startTokenServer()
			try {
				const o = await makeProvider({
					CAMUNDA_OAUTH_URL: server.url,
					ZEEBE_CLIENT_ID: 'zeebe-client',
					CAMUNDA_TOKEN_CACHE_DIR: cacheDir,
				})
				const headers = await o.getHeaders('ZEEBE')
				expect(headers.authorization).toMatch(/^Bearer /)
				expect(headers.authorization).not.toContain(plantedToken)
				await waitForRegularFile(tokenFile)
				await settle()

				// Replaced by a freshly fetched, private token.
				expect(fs.readFileSync(tokenFile, 'utf8')).not.toContain(plantedToken)
				expect(fs.statSync(tokenFile).mode & 0o077).toBe(0)
			} finally {
				await server.close()
			}
		})

		it('disables the disk cache when the cache directory belongs to another user', async () => {
			const cacheDir = makeTmpDir('oauth-925-foreign-')
			// Make the directory look foreign: the provider sees another uid.
			const realUid = process.getuid!()
			vi.spyOn(process as { getuid: () => number }, 'getuid').mockReturnValue(
				realUid + 1
			)

			const server = startTokenServer()
			try {
				const o = await makeProvider({
					CAMUNDA_OAUTH_URL: server.url,
					ZEEBE_CLIENT_ID: 'zeebe-client',
					CAMUNDA_TOKEN_CACHE_DIR: cacheDir,
				})
				const headers = await o.getHeaders('ZEEBE')
				expect(headers.authorization).toMatch(/^Bearer /)
				await settle()

				expect(fs.readdirSync(cacheDir)).toEqual([])
			} finally {
				await server.close()
			}
		})

		it('follows a symlinked cache directory to a safe target', async () => {
			const target = makeTmpDir('oauth-925-target-')
			const link = path.join(makeTmpDir('oauth-925-home-'), '.camunda')
			fs.symlinkSync(target, link)

			const server = startTokenServer()
			try {
				const o = await makeProvider({
					CAMUNDA_OAUTH_URL: server.url,
					ZEEBE_CLIENT_ID: 'zeebe-client',
					CAMUNDA_TOKEN_CACHE_DIR: link,
				})
				await o.getHeaders('ZEEBE')
				expect(
					await waitForRegularFile(
						path.join(target, 'oauth-token-zeebe-client-ZEEBE.json')
					)
				).toBe(true)
			} finally {
				await server.close()
			}
		})

		it('keeps a client id with path separators inside the cache directory', async () => {
			const parent = makeTmpDir('oauth-925-parent-')
			const cacheDir = path.join(parent, 'cache')
			const escaped = path.join(parent, 'escape-ZEEBE.json')

			const server = startTokenServer()
			try {
				const o = await makeProvider({
					CAMUNDA_OAUTH_URL: server.url,
					ZEEBE_CLIENT_ID: 'x/../../escape',
					CAMUNDA_TOKEN_CACHE_DIR: cacheDir,
				})
				await o.getHeaders('ZEEBE')
				await settle()

				expect(fs.existsSync(escaped)).toBe(false)
				expect(
					fs.readdirSync(cacheDir).some((f) => f.startsWith('oauth-token-'))
				).toBe(true)
			} finally {
				await server.close()
			}
		})
	}
)

describe.skipIf(skipOnWindows)(
	'clearCacheDir through a symlinked cache dir',
	() => {
		it('removes cached tokens from the resolved target, keeping unrelated files', async () => {
			const target = makeTmpDir('c8-clear-target-')
			const parent = makeTmpDir('c8-clear-parent-')
			const alias = path.join(parent, 'cache')
			fs.symlinkSync(target, alias)
			fs.writeFileSync(path.join(target, 'oauth-token-abc.json'), '{}', {
				mode: 0o600,
			})
			fs.writeFileSync(path.join(target, 'unrelated.txt'), 'keep')
			const { OAuthProvider } = await import('../../oauth/lib/OAuthProvider')
			OAuthProvider.clearCacheDir(alias)
			expect(fs.existsSync(alias)).toBe(false)
			expect(fs.existsSync(path.join(target, 'oauth-token-abc.json'))).toBe(
				false
			)
			expect(fs.existsSync(path.join(target, 'unrelated.txt'))).toBe(true)
		})
		it('propagates token deletion failures and keeps the link', async () => {
			if (process.getuid?.() === 0) return // root bypasses dir permissions
			const target = makeTmpDir('c8-clear-ro-target-')
			const parent = makeTmpDir('c8-clear-ro-parent-')
			const alias = path.join(parent, 'cache')
			fs.symlinkSync(target, alias)
			const token = path.join(target, 'oauth-token-abc.json')
			fs.writeFileSync(token, '{}', { mode: 0o600 })
			fs.chmodSync(target, 0o500)
			try {
				const { OAuthProvider } = await import('../../oauth/lib/OAuthProvider')
				expect(() => OAuthProvider.clearCacheDir(alias)).toThrow()
				expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true)
				expect(fs.existsSync(token)).toBe(true)
			} finally {
				fs.chmodSync(target, 0o700)
			}
		})

		it('ignores a dangling link', async () => {
			const parent = makeTmpDir('c8-clear-dangling-')
			const alias = path.join(parent, 'cache')
			fs.symlinkSync(path.join(parent, 'missing'), alias)
			const { OAuthProvider } = await import('../../oauth/lib/OAuthProvider')
			expect(() => OAuthProvider.clearCacheDir(alias)).not.toThrow()
			expect(fs.readdirSync(parent)).not.toContain('cache')
		})
	}
)
