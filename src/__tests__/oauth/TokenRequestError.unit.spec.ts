import { describe, expect, test } from 'vitest'

import {
	containsSecret,
	secretForms,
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

	test('matches a literal percent triplet exactly in JSON-escaped raw forms', () => {
		const secret = 'abc%2F"def'
		const escaped = (v: string) => JSON.stringify(v).slice(1, -1)
		expect(containsSecret(escaped(secret), [secret])).toBe(true)
		// A different credential that differs only in the literal triplet's case.
		expect(containsSecret(escaped('abc%2f"def'), [secret])).toBe(false)
		expect(containsSecret(escaped(escaped('abc%2f"def')), [secret])).toBe(false)
		// Encoded forms still match: abc%252F%22def exactly, and a real escape
		// (%2F for `/`) in any case.
		expect(containsSecret('abc%252F%22def', [secret])).toBe(true)
		expect(containsSecret(escaped('a%2fb%22c'), ['a/b"c'])).toBe(true)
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

describe('JSON-escaped secrets', () => {
	const secret = 'p"a\\s/s\tw%2Fd'

	test('redacts a secret echoed JSON-escaped in an OAuth error field', () => {
		const escaped = JSON.stringify(secret).slice(1, -1)
		const clean = TokenRequestError.fromOAuthError(
			'Token error',
			{ error: 'invalid_client', error_description: `bad ${escaped} x` },
			[secret]
		)
		expect(clean.message).not.toContain(escaped)
		expect(clean.errorDescription).toBe('bad *** x')
		expect(containsSecret(`x${escaped}x`, [secret])).toBe(true)
	})

	test('redacts repeated JSON escaping and escaped slashes', () => {
		let text = secret
		for (let depth = 1; depth <= 3; depth++) {
			text = JSON.stringify(text).slice(1, -1)
			const message = `{"msg":"${text}","msg2":"${text.replace(/\//g, '\\/')}"}`
			const clean = new TokenRequestError(message, { redact: [secret] })
			expect(clean.message).toBe('{"msg":"***","msg2":"***"}')
		}
	})

	test('redacts a slash-escaped value that is JSON-escaped again', () => {
		const esc = (t: string) => JSON.stringify(t).slice(1, -1)
		const slash = (t: string) => t.replace(/\//g, '\\/')
		const variants = [
			esc(slash(esc(secret))),
			slash(esc(slash(esc(secret)))),
			esc(esc(slash(esc(secret)))),
			esc(slash(esc(slash(esc(secret))))),
		]
		for (const text of variants) {
			const clean = new TokenRequestError(`x ${text} y`, { redact: [secret] })
			expect(clean.message).toBe('x *** y')
			expect(containsSecret(text, [secret])).toBe(true)
		}
	})

	test('redacts a JSON-escaped URL-encoded secret in a response body', () => {
		const escaped = JSON.stringify(
			JSON.stringify({ q: `client_secret=${encodeURIComponent(secret)}` })
		)
		const clean = TokenRequestError.from(
			{
				response: {
					statusCode: 401,
					body: JSON.stringify({
						error: 'invalid',
						error_description: escaped,
					}),
				},
			},
			'ctx',
			[secret]
		)
		expect(clean.errorDescription).not.toContain('w%2')
		expect(containsSecret(clean.errorDescription ?? '', [secret])).toBe(false)
	})

	test('stays linear-time and non-throwing on adversarial escaped input', () => {
		const text = '\\'.repeat(100_000) + '"'.repeat(100_000)
		const start = performance.now()
		expect(
			() => new TokenRequestError(text, { redact: ['"\\"\\', secret] })
		).not.toThrow()
		expect(performance.now() - start).toBeLessThan(2000)
	})
})

describe('overlapping secrets (property-style)', () => {
	// Small deterministic PRNG so failures are reproducible.
	function rng(seed: number) {
		return () => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff
			return seed / 0x80000000
		}
	}
	const alphabet = ['a', 'b', 'c', '%', '"', '\\', '/']

	/** Reference: mark every char covered by any occurrence of any form. */
	function reference(text: string, forms: string[]) {
		const covered = new Array<boolean>(text.length).fill(false)
		for (const f of forms) {
			for (let i = text.indexOf(f); i !== -1; i = text.indexOf(f, i + 1)) {
				for (let j = i; j < i + f.length; j++) covered[j] = true
			}
		}
		let out = ''
		for (let i = 0; i < text.length; i++) {
			if (!covered[i]) out += text[i]
			else if (i === 0 || !covered[i - 1]) out += '***'
		}
		return out
	}

	test('redacts exactly the union of every occurrence of every form', () => {
		const rand = rng(931)
		const pick = (n: number) =>
			Array.from(
				{ length: n },
				() => alphabet[Math.floor(rand() * alphabet.length)]
			).join('')
		for (let iter = 0; iter < 2000; iter++) {
			const secrets = Array.from({ length: 1 + Math.floor(rand() * 3) }, () =>
				pick(2 + Math.floor(rand() * 3))
			)
			// Build text from pieces of secrets in various forms plus noise, so
			// raw/encoded/escaped forms overlap and abut.
			let text = ''
			for (let k = 0; k < 6; k++) {
				const s = secrets[Math.floor(rand() * secrets.length)]
				const r = rand()
				const piece =
					r < 0.3
						? s
						: r < 0.5
							? encodeURIComponent(s)
							: r < 0.7
								? JSON.stringify(s).slice(1, -1)
								: pick(1 + Math.floor(rand() * 3))
				text += rand() < 0.3 ? piece.slice(1) : piece
			}
			// Exact-case forms only, since the generated text never changes
			// the case of percent escapes.
			const clean = new TokenRequestError(text, { redact: secrets }).message
			const expected = reference(text, secretForms(secrets))
			expect(clean, JSON.stringify({ text, secrets })).toBe(expected)
			for (const f of secretForms(secrets)) {
				if (!f.includes('*')) expect(clean).not.toContain(f)
			}
		}
	})
})
