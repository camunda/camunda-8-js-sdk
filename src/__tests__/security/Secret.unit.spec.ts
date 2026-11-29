import { randomUUID } from 'crypto'
import util from 'util'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CamundaEnvironmentConfigurator } from '../../lib/Configuration'
import { EnvironmentSetup } from '../../lib/EnvironmentSetup'
import {
	SECRET_CONFIG_KEYS,
	Secret,
	fingerprintSecretConfig,
	revealSecret,
	toSecret,
} from '../../lib/Secret'
import {
	BasicAuthProvider,
	BearerAuthProvider,
	CookieAuthProvider,
	OAuthProvider,
} from '../../oauth'

/**
 * Credentials must not be reachable by any default rendering of an object
 * that holds them: the config objects and the auth providers.
 * Design: https://github.com/camunda/camunda-8-js-sdk/issues/917
 */

const canary = () => `CANARY-${randomUUID()}`

/** Every way an SDK object can end up in a log line. */
function renderings(value: unknown): string[] {
	const out = [
		util.inspect(value, { depth: Infinity, showHidden: true, getters: true }),
		util.format('%s %o %O %j', value, value, value, value),
		String(value),
		`${value}`,
	]
	try {
		out.push(JSON.stringify(value) ?? '')
	} catch {
		/* circular structures are rendered by inspect above */
	}
	if (value && typeof value === 'object') {
		out.push(util.inspect({ ...value }, { depth: Infinity, showHidden: true }))
		out.push(util.inspect(Object.entries(value), { depth: Infinity }))
	}
	return out
}

function expectNoCanary(value: unknown, secret: string) {
	for (const rendered of renderings(value)) {
		expect(rendered).not.toContain(secret)
	}
}

describe('Secret', () => {
	it('redacts every default rendering and returns the value only from reveal()', () => {
		const value = canary()
		const secret = new Secret(value)
		expectNoCanary(secret, value)
		expectNoCanary({ nested: { secret } }, value)
		expect(Object.keys(secret)).toEqual([])
		expect(secret.reveal()).toBe(value)
		expect(revealSecret(secret)).toBe(value)
		expect(revealSecret('plain')).toBe('plain')
	})

	it('cannot be modified', () => {
		const secret = new Secret('a')
		expect(Object.isFrozen(secret)).toBe(true)
	})

	it('toSecret wraps strings, keeps Secrets, and treats empty as unset', () => {
		const s = new Secret('x')
		expect(toSecret(s)).toBe(s)
		expect(toSecret('y')).toBeInstanceOf(Secret)
		expect(toSecret('')).toBeUndefined()
		expect(toSecret(undefined)).toBeUndefined()
	})
})

describe('credential config keys', () => {
	let saved: NodeJS.ProcessEnv
	beforeEach(() => {
		saved = { ...process.env }
		EnvironmentSetup.wipeEnv()
	})
	afterEach(() => {
		process.env = saved
	})

	it('are held as Secret after merging explicit config', () => {
		const values = Object.fromEntries(
			SECRET_CONFIG_KEYS.map((k) => [k, canary()])
		)
		const merged =
			CamundaEnvironmentConfigurator.mergeConfigWithEnvironment(values)
		for (const key of SECRET_CONFIG_KEYS) {
			expect(merged[key]).toBeInstanceOf(Secret)
			expect(revealSecret(merged[key])).toBe(values[key])
			expectNoCanary(merged, values[key])
		}
	})

	it('are held as Secret when read from the environment', async () => {
		const values = Object.fromEntries(
			SECRET_CONFIG_KEYS.map((k) => [k, canary()])
		)
		Object.assign(process.env, values)
		const { vi } = await import('vitest')
		vi.resetModules()
		const fresh = await import('../../lib/Configuration')
		expectNoCanary(fresh.CamundaSDKConfiguration, values.ZEEBE_CLIENT_SECRET)
		const merged =
			fresh.CamundaEnvironmentConfigurator.mergeConfigWithEnvironment({})
		for (const key of SECRET_CONFIG_KEYS) {
			expect((merged[key] as { reveal(): string }).reveal()).toBe(values[key])
			expectNoCanary(merged, values[key])
		}
	})
})

describe('auth providers', () => {
	beforeEach(() => {
		EnvironmentSetup.wipeEnv()
	})

	it('OAuthProvider does not expose client secrets', () => {
		const secret = canary()
		const consoleSecret = canary()
		const provider = new OAuthProvider({
			config: {
				CAMUNDA_OAUTH_URL: 'http://localhost:1/token',
				ZEEBE_CLIENT_ID: 'id',
				ZEEBE_CLIENT_SECRET: secret,
				CAMUNDA_CONSOLE_CLIENT_ID: 'console-id',
				CAMUNDA_CONSOLE_CLIENT_SECRET: consoleSecret,
				CAMUNDA_TOKEN_DISK_CACHE_DISABLE: true,
			},
		})
		expectNoCanary(provider, secret)
		expectNoCanary(provider, consoleSecret)
	})

	it('BasicAuthProvider does not expose the password, and still sends it', async () => {
		const password = canary()
		const provider = new BasicAuthProvider({
			config: {
				CAMUNDA_BASIC_AUTH_USERNAME: 'user',
				CAMUNDA_BASIC_AUTH_PASSWORD: password,
			},
		})
		expectNoCanary(provider, password)
		const { authorization } = await provider.getHeaders('ZEEBE')
		expect(
			Buffer.from(authorization.replace('Basic ', ''), 'base64').toString()
		).toBe(`user:${password}`)
	})

	it('BearerAuthProvider does not expose the token, and still sends it', async () => {
		const token = canary()
		const provider = new BearerAuthProvider({
			config: { CAMUNDA_OAUTH_TOKEN: token },
		})
		expectNoCanary(provider, token)
		expect((await provider.getHeaders('ZEEBE')).authorization).toBe(
			`Bearer ${token}`
		)
		const next = canary()
		await provider.setToken(next)
		expectNoCanary(provider, next)
		expect((await provider.getHeaders('ZEEBE')).authorization).toBe(
			`Bearer ${next}`
		)
	})

	it('CookieAuthProvider does not expose the password', () => {
		const password = canary()
		const provider = new CookieAuthProvider({
			config: { CAMUNDA_COOKIE_AUTH_PASSWORD: password },
		})
		expectNoCanary(provider, password)
	})
})

describe('Secret review fixes (PR #918)', () => {
	const CANARY = `canary-${randomUUID()}`

	it('CamundaEnvironmentVariables does not expose plaintext credentials', async () => {
		const prev = process.env.ZEEBE_CLIENT_SECRET
		process.env.ZEEBE_CLIENT_SECRET = CANARY
		try {
			vi.resetModules()
			const { CamundaEnvironmentVariables } = await import(
				'../../lib/Configuration'
			)
			expect(JSON.stringify(CamundaEnvironmentVariables)).not.toContain(CANARY)
			expect(
				util.inspect(CamundaEnvironmentVariables, { depth: 5 })
			).not.toContain(CANARY)
		} finally {
			if (prev === undefined) delete process.env.ZEEBE_CLIENT_SECRET
			else process.env.ZEEBE_CLIENT_SECRET = prev
			vi.resetModules()
		}
	})

	it.each([
		['string', (s: string) => s],
		['Secret', (s: string) => new Secret(s)],
	])(
		'fingerprintSecretConfig distinguishes %s credentials without leaking them',
		(_, wrap) => {
			const key = (v: string) =>
				JSON.stringify(
					fingerprintSecretConfig({ ZEEBE_CLIENT_SECRET: wrap(v) })
				)
			const a = key(`a-${CANARY}`)
			const b = key(`b-${CANARY}`)
			expect(a).not.toEqual(b)
			expect(a).toEqual(key(`a-${CANARY}`))
			expect(a + b).not.toContain(CANARY)
		}
	)

	it('string and Secret forms of one credential share a cache identity', () => {
		expect(
			JSON.stringify(fingerprintSecretConfig({ ZEEBE_CLIENT_SECRET: CANARY }))
		).toEqual(
			JSON.stringify(
				fingerprintSecretConfig({ ZEEBE_CLIENT_SECRET: new Secret(CANARY) })
			)
		)
	})

	it('an explicit empty BASIC password is not restored from the environment', async () => {
		const prev = process.env.CAMUNDA_BASIC_AUTH_PASSWORD
		process.env.CAMUNDA_BASIC_AUTH_PASSWORD = CANARY
		try {
			vi.resetModules()
			const { Camunda8 } = await import('../../c8')
			expect(
				() =>
					new Camunda8({
						CAMUNDA_AUTH_STRATEGY: 'BASIC',
						CAMUNDA_BASIC_AUTH_USERNAME: 'demo',
						CAMUNDA_BASIC_AUTH_PASSWORD: '',
					})
			).toThrow(/CAMUNDA_BASIC_AUTH_PASSWORD/)
		} finally {
			if (prev === undefined) delete process.env.CAMUNDA_BASIC_AUTH_PASSWORD
			else process.env.CAMUNDA_BASIC_AUTH_PASSWORD = prev
			vi.resetModules()
		}
	}, 30_000)

	it.each([
		['string', ''],
		['Secret', new Secret('')],
	])(
		'an empty %s credential is treated as absent by every provider',
		(_form, empty) => {
			expect(toSecret(empty)).toBeUndefined()
			expect(
				() =>
					new BasicAuthProvider({
						config: {
							CAMUNDA_BASIC_AUTH_USERNAME: 'user',
							CAMUNDA_BASIC_AUTH_PASSWORD: empty,
						},
					})
			).toThrow(/CAMUNDA_BASIC_AUTH_PASSWORD/)
			expect(
				() => new BearerAuthProvider({ config: { CAMUNDA_OAUTH_TOKEN: empty } })
			).toThrow(/CAMUNDA_OAUTH_TOKEN/)
			const merged = CamundaEnvironmentConfigurator.mergeConfigWithEnvironment({
				ZEEBE_CLIENT_SECRET: empty,
				CAMUNDA_CONSOLE_CLIENT_SECRET: empty,
				CAMUNDA_OAUTH_TOKEN: empty,
				CAMUNDA_BASIC_AUTH_PASSWORD: empty,
				CAMUNDA_COOKIE_AUTH_PASSWORD: empty,
			})
			for (const key of SECRET_CONFIG_KEYS) {
				// The explicit-clear sentinel survives a re-merge with the environment.
				expect(merged[key]).toBe('')
				expect(
					CamundaEnvironmentConfigurator.mergeConfigWithEnvironment(merged)[key]
				).toBe('')
			}
		}
	)
})
