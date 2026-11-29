import { randomUUID } from 'crypto'
import fs from 'fs'
import http from 'http'
import { AddressInfo } from 'net'
import os from 'os'
import path from 'path'
import util from 'util'

import debug from 'debug'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { EnvironmentSetup } from '../../lib/EnvironmentSetup'
import { CookieAuthProvider, OAuthProvider } from '../../oauth'

/**
 * Canary test for the token-request boundary (part 2 of
 * https://github.com/camunda/camunda-8-js-sdk/issues/917).
 *
 * Each credential is a unique sentinel. Every failure path of the token
 * request is driven, all output is captured, and every thrown error is
 * inspected in depth. The sentinel must appear nowhere.
 */

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void

let captured: string[] = []
let servers: http.Server[] = []
let cacheDir: string

function capture(...args: unknown[]) {
	captured.push(util.format(...args))
}

async function listen(handler: Handler) {
	const server = http.createServer(handler)
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
	servers.push(server)
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}/token`
}

/** A URL nothing listens on. */
async function deadUrl() {
	const server = http.createServer()
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
	const { port } = server.address() as AddressInfo
	await new Promise((r) => server.close(r))
	return `http://127.0.0.1:${port}/token`
}

/** Every rendering of an error a logger or a user could produce. */
function renderError(e: unknown): string {
	const parts: string[] = []
	const seen = new Set<unknown>()
	let current: unknown = e
	while (current && !seen.has(current)) {
		seen.add(current)
		parts.push(
			util.inspect(current, {
				depth: Infinity,
				showHidden: true,
				getters: true,
			}),
			util.format('%s %o %O', current, current, current),
			String(current),
			(current as Error).stack ?? ''
		)
		try {
			parts.push(JSON.stringify(current) ?? '')
		} catch {
			/* covered by inspect */
		}
		for (const key of Reflect.ownKeys(current as object)) {
			const v = (current as Record<PropertyKey, unknown>)[key]
			parts.push(util.inspect(v, { depth: Infinity, showHidden: true }))
		}
		current = (current as { cause?: unknown }).cause
	}
	return parts.join('\n')
}

function filesIn(dir: string): string {
	if (!fs.existsSync(dir)) return ''
	return fs
		.readdirSync(dir)
		.map((f) => f + fs.readFileSync(path.join(dir, f), 'utf8'))
		.join('\n')
}

async function waitForCacheFile() {
	// Poll until the async file-cache write has produced complete token JSON.
	const deadline = Date.now() + 5000
	for (;;) {
		const done = fs.readdirSync(cacheDir).some((f) => {
			try {
				return !!JSON.parse(fs.readFileSync(path.join(cacheDir, f), 'utf8'))
					.access_token
			} catch {
				return false
			}
		})
		if (done) return
		if (Date.now() > deadline) throw new Error('cache file never written')
		await new Promise((r) => setTimeout(r, 10))
	}
}

function assertNoCanary(secret: string, errors: unknown[]) {
	for (const e of errors) {
		expect(e).toBeDefined()
		expect(renderError(e)).not.toContain(secret)
		expect(renderError(e)).not.toContain(encodeURIComponent(secret))
	}
	const out = captured.join('\n')
	expect(out).not.toContain(secret)
	expect(out).not.toContain(encodeURIComponent(secret))
	expect(filesIn(cacheDir)).not.toContain(secret)
}

beforeEach(() => {
	EnvironmentSetup.wipeEnv()
	captured = []
	servers = []
	cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canary-'))
	for (const m of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) {
		vi.spyOn(console, m).mockImplementation(capture)
	}
	vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
		captured.push(String(chunk))
		return true
	})
	vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
		captured.push(String(chunk))
		return true
	})
	debug.enable('*')
	vi.spyOn(debug, 'log').mockImplementation(capture)
})

afterEach(async () => {
	debug.disable()
	vi.restoreAllMocks()
	await Promise.all(
		servers.map((s) => {
			s.closeAllConnections()
			return new Promise((r) => s.close(r))
		})
	)
	fs.rmSync(cacheDir, { recursive: true, force: true })
})

function provider(url: string, secret: string, saas = false) {
	const p = new OAuthProvider({
		config: {
			CAMUNDA_OAUTH_URL: url,
			ZEEBE_CLIENT_ID: 'canary-client',
			ZEEBE_CLIENT_SECRET: secret,
			CAMUNDA_ZEEBE_OAUTH_AUDIENCE: 'aud',
			CAMUNDA_OAUTH_FAIL_ON_ERROR: true,
			CAMUNDA_TOKEN_CACHE_DIR: cacheDir,
			CAMUNDA_LOG_LEVEL: 'debug',
		},
	})
	if (saas) {
		;(p as unknown as { isCamundaSaaS: boolean }).isCamundaSaaS = true
	}
	return p
}

async function failures(p: OAuthProvider, times = 1) {
	const errors: unknown[] = []
	for (let i = 0; i < times; i++) {
		errors.push(
			await p.getHeaders('ZEEBE').then(
				() => undefined,
				(e) => e
			)
		)
	}
	return errors
}

const echoBody: (status: number) => Handler = (status) => (req, res) => {
	let body = ''
	req.on('data', (c) => (body += c))
	req.on('end', () => {
		res.statusCode = status
		res.setHeader('content-type', 'application/json')
		// A misbehaving IdP that echoes the request back.
		res.end(JSON.stringify({ error: 'invalid_client', echo: body }))
	})
}

describe('token request failure paths do not leak the client secret', () => {
	const secret = () => `CANARY-${randomUUID()}`

	it.each([401, 400, 403, 500, 503])(
		'HTTP %i (endpoint echoes the request)',
		async (status) => {
			const s = secret()
			const url = await listen(echoBody(status))
			const errors = await failures(provider(url, s))
			assertNoCanary(s, errors)
		}
	)

	it('SaaS 401: first error, memoised rethrow and tarpit', async () => {
		const s = secret()
		const url = await listen(echoBody(401))
		const errors = await failures(provider(url, s, true), 3)
		assertNoCanary(s, errors)
	})

	it('SaaS 401 with the disk cache off: memoised rethrow', async () => {
		const s = secret()
		const url = await listen(echoBody(401))
		const p = new OAuthProvider({
			config: {
				CAMUNDA_OAUTH_URL: url,
				ZEEBE_CLIENT_ID: 'canary-client',
				ZEEBE_CLIENT_SECRET: s,
				CAMUNDA_OAUTH_FAIL_ON_ERROR: true,
				CAMUNDA_TOKEN_DISK_CACHE_DISABLE: true,
				CAMUNDA_LOG_LEVEL: 'debug',
			},
		})
		;(p as unknown as { isCamundaSaaS: boolean }).isCamundaSaaS = true
		assertNoCanary(s, await failures(p, 3))
	})

	it('connection refused', async () => {
		const s = secret()
		assertNoCanary(s, await failures(provider(await deadUrl(), s)))
	})

	it('connection reset mid-request', async () => {
		const s = secret()
		const url = await listen((req) => req.socket.destroy())
		assertNoCanary(s, await failures(provider(url, s)))
	})

	it('malformed token response', async () => {
		const s = secret()
		const url = await listen((_req, res) => res.end('<html>not json</html>'))
		const errors = await failures(provider(url, s))
		assertNoCanary(s, errors)
		// The response body is not echoed into the message.
		expect((errors[0] as Error).message).not.toContain('<html>')
	})

	it('200 without access_token', async () => {
		const s = secret()
		const url = await listen((_req, res) => {
			res.setHeader('content-type', 'application/json')
			res.end('{}')
		})
		assertNoCanary(s, await failures(provider(url, s)))
	})

	it.each([200, 400, 401, 500])(
		'HTTP %i with the secret echoed into error and error_description',
		async (status) => {
			// Includes characters that URL-encode, so the encoded form is echoed too.
			const s = `${secret()} +&/=`
			const url = await listen((req, res) => {
				let body = ''
				req.on('data', (c) => (body += c))
				req.on('end', () => {
					const sent = new URLSearchParams(body).get('client_secret') ?? ''
					res.statusCode = status
					res.setHeader('content-type', 'application/json')
					res.end(
						JSON.stringify({
							error: `bad ${sent}`,
							error_description: `Invalid credential ${sent} ${encodeURIComponent(
								sent
							)}`,
						})
					)
				})
			})
			const errors = await failures(provider(url, s))
			assertNoCanary(s, errors)
			const e = errors[0] as { error?: string; errorDescription?: string }
			expect(e.errorDescription).toContain('Invalid credential ***')
			expect(e.error).toBe('bad ***')
		}
	)

	it('HTTP 200 OAuth error echoing a sanitiser-matching secret leaves no fragment', async () => {
		const prefix = secret()
		const s = `${prefix}/password=hidden`
		const url = await listen((req, res) => {
			let body = ''
			req.on('data', (c) => (body += c))
			req.on('end', () => {
				const sent = new URLSearchParams(body).get('client_secret') ?? ''
				res.setHeader('content-type', 'application/json')
				res.end(JSON.stringify({ error: sent, error_description: sent }))
			})
		})
		const errors = await failures(provider(url, s))
		assertNoCanary(s, errors)
		expect(renderError(errors[0])).not.toContain(prefix)
		expect(captured.join('\n')).not.toContain(prefix)
	})

	const jwt = (payload: object) =>
		[
			Buffer.from('{"alg":"none"}').toString('base64url'),
			Buffer.from(JSON.stringify(payload)).toString('base64url'),
			'sig',
		].join('.')

	const echoSecret =
		(make: (sent: string) => object): Handler =>
		(req, res) => {
			let body = ''
			req.on('data', (c) => (body += c))
			req.on('end', () => {
				const sent = new URLSearchParams(body).get('client_secret') ?? ''
				res.setHeader('content-type', 'application/json')
				res.end(JSON.stringify(make(sent)))
			})
		}

	it.each([false, true])(
		'HTTP 200 with an invalid JWT echoing the secret (disk cache disabled: %s)',
		async (diskOff) => {
			const s = secret()
			const url = await listen(
				echoSecret((sent) => ({
					// Payload is not valid JSON, so the parser error may quote it.
					access_token: [
						Buffer.from('{"alg":"none"}').toString('base64url'),
						Buffer.from(`{"x":${sent}`).toString('base64url'),
						'sig',
					].join('.'),
				}))
			)
			const p = new OAuthProvider({
				config: {
					CAMUNDA_OAUTH_URL: url,
					ZEEBE_CLIENT_ID: 'canary-client',
					ZEEBE_CLIENT_SECRET: s,
					CAMUNDA_ZEEBE_OAUTH_AUDIENCE: 'aud',
					CAMUNDA_OAUTH_FAIL_ON_ERROR: true,
					CAMUNDA_TOKEN_CACHE_DIR: cacheDir,
					CAMUNDA_TOKEN_DISK_CACHE_DISABLE: diskOff,
					CAMUNDA_LOG_LEVEL: 'debug',
				},
			})
			const errors = await failures(p)
			assertNoCanary(s, errors)
			expect((errors[0] as Error).message).toContain('not a valid JWT')
		}
	)

	it('HTTP 200 success with an extra echoed field does not cache it', async () => {
		const s = secret()
		const url = await listen(
			echoSecret((sent) => ({
				access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 3600 }),
				token_type: 'Bearer',
				expires_in: 3600,
				echo: sent,
			}))
		)
		const p = provider(url, s)
		await p.getHeaders('ZEEBE')
		await waitForCacheFile()
		assertNoCanary(s, [])
		expect(
			util.inspect(p, { depth: Infinity, showHidden: true })
		).not.toContain(s)
	})

	it.each([
		['credential-valued exp', (sent: string) => ({ exp: sent }), {}],
		['nested scope echo', () => ({ exp: 9999999999 }), { scope: 'ECHO' }],
		['string scope echo', () => ({ exp: 9999999999 }), { scope: 'S' }],
		[
			'string token_type echo',
			() => ({ exp: 9999999999 }),
			{ token_type: 'S' },
		],
		[
			'string expires_in echo',
			() => ({ exp: 9999999999 }),
			{ expires_in: 'S' },
		],
	])(
		'HTTP 200 with %s is rejected and not cached',
		async (_n, claims, meta) => {
			const s = secret()
			const url = await listen(
				echoSecret((sent) => {
					const m: Record<string, unknown> = {}
					for (const [k, v] of Object.entries(meta)) {
						m[k] = v === 'ECHO' ? { echo: sent } : `x ${sent}`
					}
					return { access_token: jwt(claims(sent)), ...m }
				})
			)
			const p = provider(url, s)
			const errors = await failures(p)
			expect(errors[0]).toBeInstanceOf(Error)
			assertNoCanary(s, errors)
			expect(
				util.inspect(p, { depth: Infinity, showHidden: true })
			).not.toContain(s)
		}
	)

	it.each([
		['URL-encoded', 'scope', encodeURIComponent],
		[
			'form-encoded',
			'scope',
			(v: string) => new URLSearchParams({ x: v }).toString().slice(2),
		],
		['URL-encoded', 'token_type', encodeURIComponent],
		[
			'form-encoded',
			'token_type',
			(v: string) => new URLSearchParams({ x: v }).toString().slice(2),
		],
	])(
		'HTTP 200 with a %s secret echoed into %s is rejected and not cached',
		async (_form, field, encode) => {
			// Space, +, / and = make every encoding differ from the raw value.
			const s = `${secret()} +/=`
			const forms = [
				s,
				encodeURIComponent(s),
				new URLSearchParams({ x: s }).toString().slice(2),
			]
			const url = await listen(
				echoSecret((sent) => ({
					access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 3600 }),
					expires_in: 3600,
					[field]: `x ${encode(sent)}`,
				}))
			)
			const p = provider(url, s)
			const errors = await failures(p)
			expect(errors[0]).toBeInstanceOf(Error)
			assertNoCanary(s, errors)
			const everything = [
				...errors.map(renderError),
				captured.join('\n'),
				filesIn(cacheDir),
				util.inspect(p, { depth: Infinity, showHidden: true }),
			].join('\n')
			for (const f of forms) {
				expect(everything).not.toContain(f)
			}
		}
	)

	it.each([
		[
			'secret in the JWT signature segment',
			(sent: string) => ({
				access_token: `${jwt({ exp: 9999999999 })}${sent}`,
				expires_in: 3600,
			}),
			() => `CANARY-${randomUUID()}`,
		],
		[
			'digits-only secret echoed as a string expires_in',
			(sent: string) => ({
				access_token: jwt({ exp: 9999999999 }),
				expires_in: sent,
			}),
			() => '1234567890123456',
		],
		[
			'digits-only secret echoed as a numeric expires_in',
			(sent: string) => ({
				access_token: jwt({ exp: 9999999999 }),
				expires_in: Number(sent),
			}),
			() => '1234567890123456',
		],
	])(
		'HTTP 200 success with %s is rejected and not cached',
		async (_n, body, mkSecret) => {
			const s = mkSecret()
			const url = await listen(echoSecret(body))
			const p = provider(url, s)
			const errors = await failures(p)
			expect(errors[0]).toBeInstanceOf(Error)
			assertNoCanary(s, errors)
			expect(
				util.inspect(p, { depth: Infinity, showHidden: true })
			).not.toContain(s)
		}
	)

	it('errors keep the status code so callers can still branch on it', async () => {
		const url = await listen(echoBody(401))
		const [e] = await failures(provider(url, secret()))
		expect((e as { statusCode?: number }).statusCode).toBe(401)
	})
})

describe('cookie login does not leak the password', () => {
	it('sends the password in the request body, not the URL, and errors are clean', async () => {
		const password = `CANARY-${randomUUID()}`
		let seenUrl = ''
		let seenBody = ''
		const url = await listen((req, res) => {
			seenUrl = req.url ?? ''
			req.on('data', (c) => (seenBody += c))
			req.on('end', () => {
				res.statusCode = 401
				res.setHeader('content-type', 'application/json')
				res.end(
					JSON.stringify({
						error: `bad login for ${req.url} ${seenBody}`,
						error_description: `Invalid credential ${password}`,
					})
				)
			})
		})
		const p = new CookieAuthProvider({
			config: {
				CAMUNDA_COOKIE_AUTH_URL: url,
				CAMUNDA_COOKIE_AUTH_USERNAME: 'demo',
				CAMUNDA_COOKIE_AUTH_PASSWORD: password,
				CAMUNDA_LOG_LEVEL: 'debug',
			},
		})
		const e = await p.getHeaders('OPERATE').then(
			() => undefined,
			(err) => err
		)
		expect(seenUrl).not.toContain(password)
		expect(new URLSearchParams(seenBody).get('password')).toBe(password)
		assertNoCanary(password, [e])
	})
})
