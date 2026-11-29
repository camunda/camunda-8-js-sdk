import fs from 'fs'
import http from 'http'
import { AddressInfo } from 'net'
import os from 'os'
import path from 'path'

import jwt from 'jsonwebtoken'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { EnvironmentSetup } from '../../lib/EnvironmentSetup'

/**
 * Token disk cache robustness. See
 * https://github.com/camunda/camunda-8-js-sdk/issues/927
 */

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

// Plant a cache file the way the SDK writes one: private (0600). The SDK
// refuses a token file with group/other access before parsing it (#925), so a
// default-mode file would never reach the format checks these tests exercise.
function plant(file: string, content: string) {
	fs.writeFileSync(file, content, { mode: 0o600 })
}

function makeTmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-robust-'))
	tmpDirs.push(dir)
	return dir
}

function startTokenServer() {
	let count = 0
	const server = http.createServer((req, res) => {
		req.resume()
		req.on('end', () => {
			count++
			const token = jwt.sign({ n: count }, 'secret', { expiresIn: 3600 })
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ access_token: token, expires_in: 3600 }))
		})
	})
	server.listen()
	const port = (server.address() as AddressInfo).port
	return {
		url: `http://127.0.0.1:${port}`,
		count: () => count,
		close: () => new Promise<void>((r) => server.close(() => r())),
	}
}

async function loadProvider() {
	const { OAuthProvider } = (await vi.importActual('../../oauth')) as {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		OAuthProvider: any
	}
	return OAuthProvider
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function make(OAuthProvider: any, url: string, dir: string, clientId = 'cid') {
	return new OAuthProvider({
		config: {
			CAMUNDA_OAUTH_URL: url,
			ZEEBE_CLIENT_ID: clientId,
			ZEEBE_CLIENT_SECRET: 'secret',
			CAMUNDA_ZEEBE_OAUTH_AUDIENCE: 'zeebe.camunda.io',
			CAMUNDA_TOKEN_CACHE_DIR: dir,
			CAMUNDA_OAUTH_FAIL_ON_ERROR: true,
		},
	})
}

describe('token disk cache: files from other SDK versions', () => {
	it('reads an older file without an expiry field, deriving it from the JWT', async () => {
		const OAuthProvider = await loadProvider()
		const dir = makeTmpDir()
		const server = startTokenServer()
		try {
			const legacy = jwt.sign({ legacy: true }, 'secret', { expiresIn: 3600 })
			plant(
				path.join(dir, 'oauth-token-cid-ZEEBE.json'),
				JSON.stringify({ access_token: legacy, audience: 'ZEEBE' })
			)
			const o = make(OAuthProvider, server.url, dir)
			const h = await o.getHeaders('ZEEBE')
			expect(h.authorization).toBe(`Bearer ${legacy}`)
			expect(server.count()).toBe(0)
		} finally {
			await server.close()
		}
	})

	it('ignores a string expiry that conflicts with an expired JWT', async () => {
		const OAuthProvider = await loadProvider()
		const dir = makeTmpDir()
		const server = startTokenServer()
		try {
			const expired = jwt.sign(
				{ legacy: true, exp: Math.floor(Date.now() / 1000) - 3600 },
				'secret'
			)
			plant(
				path.join(dir, 'oauth-token-cid-ZEEBE.json'),
				JSON.stringify({
					access_token: expired,
					audience: 'ZEEBE',
					expiry: String(Math.floor(Date.now() / 1000) + 3600),
				})
			)
			const o = make(OAuthProvider, server.url, dir)
			const h = await o.getHeaders('ZEEBE')
			expect(h.authorization).not.toBe(`Bearer ${expired}`)
			expect(server.count()).toBe(1)
		} finally {
			await server.close()
		}
	})

	it.each([
		['an expired JWT exp', Math.floor(Date.now() / 1000) - 3600],
		['a non-numeric JWT exp', 'invalid'],
	])('ignores a numeric file expiry when the JWT has %s', async (_l, exp) => {
		const OAuthProvider = await loadProvider()
		const dir = makeTmpDir()
		const server = startTokenServer()
		try {
			// Built by hand: jsonwebtoken rejects a non-numeric exp.
			const b64 = (o: object) =>
				Buffer.from(JSON.stringify(o)).toString('base64url')
			const bad = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ exp })}.sig`
			plant(
				path.join(dir, 'oauth-token-cid-ZEEBE.json'),
				JSON.stringify({
					access_token: bad,
					audience: 'ZEEBE',
					expiry: Math.floor(Date.now() / 1000) + 3600,
				})
			)
			const o = make(OAuthProvider, server.url, dir)
			const h = await o.getHeaders('ZEEBE')
			expect(h.authorization).not.toBe(`Bearer ${bad}`)
			expect(server.count()).toBe(1)
		} finally {
			await server.close()
		}
	})

	it.each([
		['false', false],
		['0', 0],
		['an empty string', ''],
		['null', null],
	])(
		'rejects a JWT whose payload decodes to %s despite a numeric file expiry',
		async (_l, payload) => {
			const OAuthProvider = await loadProvider()
			const dir = makeTmpDir()
			const server = startTokenServer()
			try {
				const b64 = (o: unknown) =>
					Buffer.from(JSON.stringify(o)).toString('base64url')
				const bad = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.sig`
				plant(
					path.join(dir, 'oauth-token-cid-ZEEBE.json'),
					JSON.stringify({
						access_token: bad,
						audience: 'ZEEBE',
						expiry: Math.floor(Date.now() / 1000) + 3600,
					})
				)
				const o = make(OAuthProvider, server.url, dir)
				const h = await o.getHeaders('ZEEBE')
				expect(h.authorization).not.toBe(`Bearer ${bad}`)
				expect(server.count()).toBe(1)
			} finally {
				await server.close()
			}
		}
	)

	it.each([
		['corrupt JSON', '{not json'],
		['unknown shape', JSON.stringify({ version: 99, data: 'x' })],
		[
			'non-JWT token without expiry',
			JSON.stringify({ access_token: 'opaque' }),
		],
	])(
		'discards a %s file once, then uses the refetched token',
		async (_label, content) => {
			const OAuthProvider = await loadProvider()
			const dir = makeTmpDir()
			const server = startTokenServer()
			try {
				const file = path.join(dir, 'oauth-token-cid-ZEEBE.json')
				plant(file, content)
				const o = make(OAuthProvider, server.url, dir)
				await o.getHeaders('ZEEBE')
				expect(server.count()).toBe(1)
				// async file write
				await vi.waitFor(() => {
					const written = JSON.parse(fs.readFileSync(file, 'utf8'))
					expect(typeof written.expiry).toBe('number')
				})
				// A new instance reads the fresh file; no re-fetch loop.
				const o2 = make(OAuthProvider, server.url, dir)
				await o2.getHeaders('ZEEBE')
				expect(server.count()).toBe(1)
			} finally {
				await server.close()
			}
		}
	)
})

describe('token disk cache: concurrent writers', () => {
	it('publishes atomically: no temp files left, mode 0o600', async () => {
		const OAuthProvider = await loadProvider()
		const dir = makeTmpDir()
		const server = startTokenServer()
		try {
			const file = path.join(dir, 'oauth-token-cid-ZEEBE.json')
			await make(OAuthProvider, server.url, dir).getHeaders('ZEEBE')
			await vi.waitFor(() => expect(fs.existsSync(file)).toBe(true))
			expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
			if (process.platform !== 'win32') {
				expect(fs.statSync(file).mode & 0o077).toBe(0)
			}
		} finally {
			await server.close()
		}
	})

	it('never deletes a rejected file, and reads a valid replacement even on a reused inode', async () => {
		const OAuthProvider = await loadProvider()
		const dir = makeTmpDir()
		const server = startTokenServer()
		try {
			const file = path.join(dir, 'oauth-token-cid-ZEEBE.json')
			plant(file, '{not json')
			const unlink = vi.spyOn(fs, 'unlinkSync')
			const o = make(OAuthProvider, server.url, dir)
			o.useFileCache = true
			vi.spyOn(o, 'sendToFileCache').mockImplementation(() => undefined)
			await o.getHeaders('ZEEBE')
			o.flushMemoryCache()
			expect(server.count()).toBe(1)
			expect(fs.readFileSync(file, 'utf8')).toBe('{not json')
			expect(unlink.mock.calls.filter((c) => c[0] === file)).toEqual([])
			// Overwrite in place: same inode, new valid contents. It must be
			// read, not skipped as the rejected file.
			const ino = fs.statSync(file).ino
			const access_token = jwt.sign({ r: 1 }, 'secret', { expiresIn: 3600 })
			fs.writeFileSync(file, JSON.stringify({ access_token }))
			expect(fs.statSync(file).ino).toBe(ino)
			const headers = await o.getHeaders('ZEEBE')
			expect(headers.authorization).toBe(`Bearer ${access_token}`)
			expect(server.count()).toBe(1)
		} finally {
			await server.close()
		}
	})

	it('skips a rejected file without re-warning until a write replaces it', async () => {
		const OAuthProvider = await loadProvider()
		const dir = makeTmpDir()
		const server = startTokenServer()
		try {
			const file = path.join(dir, 'oauth-token-cid-ZEEBE.json')
			plant(file, '{not json')
			const o = make(OAuthProvider, server.url, dir)
			o.useFileCache = true
			// Writes fail, so the bad file stays; reads must not loop on it.
			vi.spyOn(o, 'sendToFileCache').mockImplementation(() => undefined)
			const warn = vi.spyOn(o.log, 'warn')
			for (let i = 0; i < 3; i++) {
				await o.getHeaders('ZEEBE')
				o.flushMemoryCache()
			}
			const ignores = warn.mock.calls.filter((c) =>
				String(c[0]).includes('Ignoring cache file')
			)
			expect(ignores).toHaveLength(1)
			expect(fs.readFileSync(file, 'utf8')).toBe('{not json')
			expect(server.count()).toBe(3)
		} finally {
			await server.close()
		}
	})
})

describe('token disk cache: filenames', () => {
	it('keeps short safe client ids unchanged (compatible with earlier versions)', async () => {
		const OAuthProvider = await loadProvider()
		expect(OAuthProvider.safeFileNameComponent('my-client_1.x')).toBe(
			'my-client_1.x'
		)
	})

	it('never maps an encoded id onto a passed-through id', async () => {
		const OAuthProvider = await loadProvider()
		for (const id of ['a'.repeat(1000), 'x:y', 'ü'.repeat(300)]) {
			const encoded = OAuthProvider.safeFileNameComponent(id)
			expect(encoded.length).toBeGreaterThan(64)
			// The encoded value, used as a client id, is itself re-encoded.
			expect(OAuthProvider.safeFileNameComponent(encoded)).not.toBe(encoded)
		}
	})

	it.each([
		['long', 'a'.repeat(1000)],
		['unsafe characters', 'https://idp/realms/x?client=a<b>c:d|e*f"g\\h'],
		['multi-byte', 'ü'.repeat(300)],
	])(
		'hashes a %s client id into a short, portable filename',
		async (_l, id) => {
			const OAuthProvider = await loadProvider()
			const dir = makeTmpDir()
			const server = startTokenServer()
			try {
				const o = make(OAuthProvider, server.url, dir, id)
				await o.getHeaders('ZEEBE')
				await vi.waitFor(() => {
					const f = fs.readdirSync(dir)
					expect(f).toHaveLength(1)
					JSON.parse(fs.readFileSync(path.join(dir, f[0]), 'utf8'))
				})
				const files = fs.readdirSync(dir)
				const name = files[0]
				expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255)
				expect(name).toMatch(/^[A-Za-z0-9._-]+$/)
				// Distinct ids must not collide.
				expect(OAuthProvider.safeFileNameComponent(id)).not.toBe(
					OAuthProvider.safeFileNameComponent(id + 'x')
				)
				// The tarpit filename uses the same rule.
				const tarpit = o.getTarpitFilePath({
					clientId: id,
					clientSecret: { reveal: () => 's' },
					audienceType: 'ZEEBE',
				})
				expect(Buffer.byteLength(path.basename(tarpit))).toBeLessThanOrEqual(
					255
				)
				expect(path.basename(tarpit)).toMatch(/^[A-Za-z0-9._-]+$/)
			} finally {
				await server.close()
			}
		}
	)
})

// Permission-based failures need POSIX semantics and a non-root user.
const canChmod =
	process.platform !== 'win32' &&
	!(typeof process.getuid === 'function' && process.getuid() === 0)

describe('token disk cache: no repeated clearing', () => {
	it('falls back to memory once when an invalid entry cannot be removed', async () => {
		const OAuthProvider = await loadProvider()
		const dir = makeTmpDir()
		const server = startTokenServer()
		try {
			// A directory where the token file should be. readSecureFile refuses
			// it (not a regular file) and does not delete it (#925): it is
			// never parsed or discarded. The first write cannot replace it, so
			// the disk cache is switched off once and tokens stay in memory.
			const file = path.join(dir, 'oauth-token-cid-ZEEBE.json')
			fs.mkdirSync(file)
			const o = make(OAuthProvider, server.url, dir)
			const warn = vi.spyOn(o.log, 'warn')
			for (let i = 0; i < 5; i++) {
				await o.getHeaders('ZEEBE')
				o.flushMemoryCache()
			}
			expect(o.useFileCache).toBe(false)
			const disables = warn.mock.calls.filter((c) =>
				String(c[0]).includes('Disabling the OAuth token disk cache')
			)
			expect(disables).toHaveLength(1)
			const refusals = warn.mock.calls.filter((c) =>
				String(c[0]).includes('Ignoring OAuth token cache file')
			)
			expect(refusals).toHaveLength(1)
			const discards = warn.mock.calls.filter((c) =>
				String(c[0]).includes('Discarding cache file')
			)
			expect(discards).toHaveLength(0)
			expect(fs.statSync(file).isDirectory()).toBe(true)
			expect(server.count()).toBe(5)
		} finally {
			await server.close()
		}
	})

	it.skipIf(!canChmod)(
		'stops writing to disk after the first write failure',
		async () => {
			const OAuthProvider = await loadProvider()
			const dir = makeTmpDir()
			const server = startTokenServer()
			try {
				const o = make(OAuthProvider, server.url, dir)
				fs.chmodSync(dir, 0o500)
				const warn = vi.spyOn(o.log, 'warn')
				for (let i = 0; i < 3; i++) {
					await o.getHeaders('ZEEBE')
					await vi.waitFor(() => expect(o.useFileCache).toBe(false))
					o.flushMemoryCache()
				}
				expect(o.useFileCache).toBe(false)
				const disables = warn.mock.calls.filter((c) =>
					String(c[0]).includes('Disabling the OAuth token disk cache')
				)
				expect(disables).toHaveLength(1)
				expect(server.count()).toBe(3)
			} finally {
				fs.chmodSync(dir, 0o700)
				await server.close()
			}
		}
	)
})
