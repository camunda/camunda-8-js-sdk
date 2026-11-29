import { describe, expect, test } from 'vitest'

import { TokenRequestError } from '../../oauth/lib/TokenRequestError'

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
})
