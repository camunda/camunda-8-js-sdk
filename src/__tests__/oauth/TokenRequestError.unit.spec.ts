import { describe, expect, test } from 'vitest'

import {
	containsSecret,
	TokenRequestError,
} from '../../oauth/lib/TokenRequestError'

const SECRET = 'canary-secret-value-123'

describe('TokenRequestError.from', () => {
	test('sanitises the message of a non-HTTP error that echoes the request', () => {
		const e = new Error(
			`Request failed for https://user:${SECRET}@auth.example.com/token?client_secret=${SECRET} Authorization: Bearer ${SECRET}`
		)
		const clean = TokenRequestError.from(e, 'Error requesting token')
		expect(clean.message).not.toContain(SECRET)
		expect(clean.message.startsWith('Error requesting token: ')).toBe(true)
	})

	test('adds context to an inner TokenRequestError and keeps its fields', () => {
		const inner = new TokenRequestError('401 Unauthorized', { statusCode: 401 })
		const clean = TokenRequestError.from(
			inner,
			'Error requesting token for Client Id abc'
		)
		expect(clean.message).toBe(
			'Error requesting token for Client Id abc: 401 Unauthorized'
		)
		expect(clean.statusCode).toBe(401)
		expect(clean).toBeInstanceOf(TokenRequestError)
	})

	test('does not add the same context twice', () => {
		const ctx = 'Error requesting token for Client Id abc'
		const once = TokenRequestError.from(new Error('x'), ctx)
		expect(TokenRequestError.from(once, ctx)).toBe(once)
	})

	test.each(['error', 'error_description'])(
		'redacts a secret in %s that straddles the 200-char truncation',
		(field) => {
			const secret = 'opaque-pw-ABCDEFGHIJKLMNOPQRSTUVWXYZ'
			const body = JSON.stringify({ [field]: 'x'.repeat(190) + secret })
			const clean = TokenRequestError.from(
				{ response: { statusCode: 400, body } },
				'ctx',
				[secret]
			)
			const fragment = secret.slice(0, 10)
			expect(clean.message).not.toContain(fragment)
			expect(clean.error ?? '').not.toContain(fragment)
			expect(clean.errorDescription ?? '').not.toContain(fragment)
		}
	)

	test('redacts a secret straddling the truncation of a non-HTTP message', () => {
		const secret = 'opaque-pw-ABCDEFGHIJKLMNOPQRSTUVWXYZ'
		const clean = TokenRequestError.from(
			new Error('x'.repeat(190) + secret),
			'ctx',
			[secret]
		)
		expect(clean.message).not.toContain(secret.slice(0, 10))
	})

	test.each([
		'CANARY-prefix/password=hidden',
		'CANARY-prefix Authorization: x',
		'CANARY-prefix Bearer abc.def',
	])('redacts a sanitiser-matching secret %s before sanitising', (secret) => {
		const fragment = 'CANARY-prefix'
		const viaCtor = new TokenRequestError(`Failed: ${secret} - ${secret}`, {
			error: secret,
			errorDescription: secret,
			redact: [secret],
		})
		const viaFrom = TokenRequestError.from(
			{
				response: {
					statusCode: 400,
					body: JSON.stringify({ error: secret, error_description: secret }),
				},
			},
			'ctx',
			[secret]
		)
		const viaMessage = TokenRequestError.from(new Error(secret), 'ctx', [
			secret,
		])
		for (const e of [viaCtor, viaFrom, viaMessage]) {
			expect(e.message).not.toContain(fragment)
			expect(e.error ?? '').not.toContain(fragment)
			expect(e.errorDescription ?? '').not.toContain(fragment)
		}
	})
})

describe('percent-escape case', () => {
	const secret = 'CANARY/value+x y'
	// encodeURIComponent gives CANARY%2Fvalue%2Bx%20y; servers may echo any case.
	test.each([
		['lowercase', 'CANARY%2fvalue%2bx%20y'],
		['mixed-case', 'CANARY%2Fvalue%2bx+y'],
	])('redacts a secret echoed with %s escapes', (_name, echoed) => {
		expect(containsSecret(`invalid ${echoed}`, [secret])).toBe(true)
		const clean = TokenRequestError.from(
			{
				response: {
					statusCode: 400,
					body: JSON.stringify({
						error: 'invalid_client',
						error_description: `bad secret ${echoed}`,
					}),
				},
			},
			'ctx',
			[secret]
		)
		expect(clean.message).not.toContain('CANARY')
		expect(clean.errorDescription ?? '').not.toContain('CANARY')
	})

	test('keeps other credential characters case-sensitive', () => {
		expect(containsSecret('canary/VALUE+X Y', [secret])).toBe(false)
	})

	test('matches a literal percent triplet in a raw secret exactly', () => {
		expect(containsSecret('abc%2fdef', ['abc%2Fdef'])).toBe(false)
		expect(containsSecret('abc%2Fdef', ['abc%2Fdef'])).toBe(true)
		// Its encoded form encodes the literal `%` (abc%252Fdef); that is matched,
		// while abc%252fdef decodes to a different value and is not.
		expect(containsSecret('abc%252Fdef', ['abc%2Fdef'])).toBe(true)
		expect(containsSecret('abc%252fdef', ['abc%2Fdef'])).toBe(false)
	})
})

describe('overlapping secrets', () => {
	test.each([
		['suffix overlaps prefix', 'abcdefghi'],
		['reverse order', 'defghiabcdef'],
		['nested in a longer run', 'xxabcdefghiyy'],
		['repeated overlap', 'abcdefghi abcdefghi'],
	])('redacts every character of overlapping secrets (%s)', (_name, text) => {
		const secrets = ['abcdef', 'defghi']
		const clean = new TokenRequestError(text, { redact: secrets })
		for (const fragment of ['abc', 'def', 'ghi']) {
			expect(clean.message).not.toContain(fragment)
		}
		expect(containsSecret(text, secrets)).toBe(true)
	})

	test('redacts overlapping encoded and raw forms', () => {
		const secrets = ['a b', 'b+c']
		const clean = new TokenRequestError('x a+b%2Bc y', { redact: secrets })
		expect(clean.message).not.toMatch(/a\+b|b%2Bc/)
	})

	test('redacts overlaps in linear time', () => {
		const text = 'ab'.repeat(50_000)
		const start = performance.now()
		const clean = new TokenRequestError(text, { redact: ['aba', 'bab'] })
		expect(performance.now() - start).toBeLessThan(1000)
		expect(clean.message).not.toMatch(/[ab]{2}/)
	})
})
