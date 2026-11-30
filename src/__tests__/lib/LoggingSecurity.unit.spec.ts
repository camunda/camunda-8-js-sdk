import fs from 'node:fs'
import { performance } from 'node:perf_hooks'

import { afterEach, describe, expect, it, vi } from 'vitest'

import safeStringify, {
	CamundaSupportLogger,
	errorForLogging,
	sanitizeSensitiveString,
} from '../../lib/CamundaSupportLogger'
import { CamundaPlatform8Configuration } from '../../lib/Configuration'
import { gotBeforeErrorHook } from '../../lib/GotErrors'
import { beforeCallHook, supportLogger } from '../../lib/GotHooks'
import { NormalizedOptions, RequestError } from '../../lib/HttpClient'

// Linear sanitizing of these inputs takes a few milliseconds; quadratic
// backtracking takes seconds, so a generous budget is free of timing noise.
const ADVERSARIAL_INPUT_LENGTH = 256_000
const SANITIZE_BUDGET_MS = 500

afterEach(() => {
	vi.restoreAllMocks()
})

describe('HTTP diagnostic logging', () => {
	it('does not log request bodies, authorization, cookies, or TLS keys', () => {
		const log = vi
			.spyOn(supportLogger, 'log')
			.mockImplementation(() => undefined)
		const options = {
			context: {},
			method: 'POST',
			url: new URL(
				'https://api.example.test/v1/jobs?access_token=query-token&tenant=one'
			),
			headers: {
				authorization: 'Bearer header-token',
				cookie: 'session=cookie-secret',
				'content-type': 'application/json',
			},
			body: JSON.stringify({ client_secret: 'body-secret' }),
			https: {
				key: 'private-key-material',
				cert: 'client-certificate-material',
			},
		} as unknown as NormalizedOptions

		beforeCallHook(options)

		const output = safeStringify(log.mock.calls)
		expect(output).toContain('POST')
		expect(output).toContain('/v1/jobs')
		expect(output).not.toContain('access_token')
		expect(output).not.toContain('query-token')
		expect(output).not.toContain('header-token')
		expect(output).not.toContain('cookie-secret')
		expect(output).not.toContain('body-secret')
		expect(output).not.toContain('private-key-material')
		expect(output).not.toContain('client-certificate-material')
	})

	it('does not attach raw request options to support-log errors', () => {
		const log = vi
			.spyOn(supportLogger, 'log')
			.mockImplementation(() => undefined)
		const options = {
			context: {},
			method: 'POST',
			url: new URL('https://api.example.test/v1/jobs?access_token=query-token'),
			headers: { authorization: 'Bearer header-token' },
			body: 'client_secret=body-secret',
		}
		const error = Object.assign(new Error('request failed'), {
			code: 'ERR_TEST',
			options,
			request: { options },
		}) as unknown as RequestError

		gotBeforeErrorHook({} as CamundaPlatform8Configuration)(error)

		const output = safeStringify(log.mock.calls)
		expect(output).not.toContain('requestOptions')
		expect(output).not.toContain('query-token')
		expect(output).not.toContain('header-token')
		expect(output).not.toContain('body-secret')
	})

	it('redacts every cookie in invalid response headers', async () => {
		const log = vi
			.spyOn(supportLogger, 'log')
			.mockImplementation(() => undefined)
		const options = {
			context: {},
			method: 'GET',
			url: new URL('https://api.example.test/v1/clusters'),
			headers: {},
		}
		const error = Object.assign(new Error('Invalid header token'), {
			options,
			request: { options },
			response: {
				headers: {
					'set-cookie': [
						'session=first-cookie-secret',
						'refresh=second-cookie-secret',
					],
				},
			},
		}) as unknown as RequestError

		const result = await gotBeforeErrorHook(
			{} as CamundaPlatform8Configuration
		)(error)
		const output = `${safeStringify(log.mock.calls)}\n${safeStringify(result)}`

		expect(output).not.toContain('first-cookie-secret')
		expect(output).not.toContain('second-cookie-secret')
	})

	it('omits credential-bearing URLs from support-log error text', async () => {
		const log = vi
			.spyOn(supportLogger, 'log')
			.mockImplementation(() => undefined)
		const credentialUrl =
			'https://api-user:url-password@api.example.test/v1/jobs?api_key=query-secret'
		const options = {
			context: {},
			method: 'POST',
			url: new URL(credentialUrl),
			headers: {},
		}
		const error = Object.assign(
			new Error(`Request failed for ${credentialUrl}`),
			{
				code: 'ERR_TEST',
				options,
				request: { options },
				originalStack: `RequestError: ${credentialUrl}`,
			}
		) as unknown as RequestError
		error.stack = `RequestError: ${credentialUrl}`

		const result = await gotBeforeErrorHook(
			{} as CamundaPlatform8Configuration
		)(error)
		const output = safeStringify(log.mock.calls)

		expect(output).not.toContain('api-user')
		expect(output).not.toContain('url-password')
		expect(output).not.toContain('query-secret')
		expect(result.message).toContain(credentialUrl)
		expect(result.stack).toContain(credentialUrl)
	})

	it('logs only safe metadata when a response body echoes credentials', async () => {
		const log = vi
			.spyOn(supportLogger, 'log')
			.mockImplementation(() => undefined)
		const options = {
			context: {
				stack: 'at caller (app.ts:1:1)',
				__stackTrace: {
					stacks: [{ location: 'at caller (app.ts:1:1)' }],
					requestId: 'request-1',
					capturedAt: 0,
				},
			},
			method: 'POST',
			url: new URL('https://api.example.test/v1/jobs'),
			headers: {},
		}
		// HTTPError appends non-HTML response bodies to error.message, which is
		// repeated in the header of the synthesized and original stacks. Body
		// lines can look like stack frames.
		const error = Object.assign(
			new Error(
				'Request failed - {"tenantSecret":"echoed-credential"}\n' +
					'    at echoed-frame-credential\n' +
					'RequestId: echoed-request-credential'
			),
			{
				code: 'ERR_TEST',
				options,
				request: { options },
			}
		) as unknown as RequestError

		await gotBeforeErrorHook({} as CamundaPlatform8Configuration)(error)
		const output = safeStringify(log.mock.calls)

		expect(output).not.toContain('echoed-')
		expect(output).not.toContain('tenantSecret')
		expect(output).not.toContain('"message"')
		expect(output).not.toContain('"detail"')
		expect(output).toContain('"method": "POST"')
		expect(output).toContain('at caller (app.ts:1:1)')
		expect(output).toContain('"requestId": "request-1"')
	})
})

describe('CamundaSupportLogger redaction', () => {
	it('recursively redacts credentials from structured and string log data', () => {
		const input = {
			authorization: 'Bearer access-token',
			headers: {
				Authorization: 'Basic basic-token',
				Cookie: 'session=cookie-secret',
				'Set-Cookie': 'refresh=cookie-refresh',
				'X-Debug': 'safe-header',
			},
			request: {
				body: 'client_secret=client-secret&grant_type=client_credentials',
				https: {
					key: 'tls-private-key',
					cert: 'tls-certificate',
				},
			},
			access_token: 'response-access-token',
			refresh_token: 'response-refresh-token',
			CAMUNDA_BASIC_AUTH_PASSWORD: 'basic-auth-password',
			CAMUNDA_COOKIE_AUTH_PASSWORD: 'cookie-auth-password',
			CAMUNDA_CUSTOM_ROOT_CERT_STRING: 'inline-root-certificate',
			ZEEBE_CLIENT_SECRET: 'configured-client-secret',
			customSSL: {
				certChain: Buffer.from('client-certificate-chain'),
				rootCerts: Buffer.from('root-certificate-chain'),
				privateKey: Buffer.from('private-key'),
			},
			nested: {
				password: 'nested-password',
				message:
					'authorization=Bearer message-token client_secret=message-secret\n' +
					'-----BEGIN PRIVATE KEY-----\nunqualified-private-key\n-----END PRIVATE KEY-----\n' +
					'-----BEGIN RSA PRIVATE KEY-----\nrsa-private-key\n-----END RSA PRIVATE KEY-----',
			},
		}

		const output = safeStringify(input)

		for (const secret of [
			'access-token',
			'basic-token',
			'cookie-secret',
			'cookie-refresh',
			'client-secret',
			'tls-private-key',
			'tls-certificate',
			'response-access-token',
			'response-refresh-token',
			'basic-auth-password',
			'cookie-auth-password',
			'configured-client-secret',
			'unqualified-private-key',
			'rsa-private-key',
			'nested-password',
			'message-token',
			'message-secret',
		]) {
			expect(output).not.toContain(secret)
		}
		expect(output).toContain('[REDACTED]')
		expect(output).toContain('safe-header')
		expect(output).toContain('"certChain": "[REDACTED]"')
		expect(output).toContain('"rootCerts": "[REDACTED]"')
		expect(output).toContain('"CAMUNDA_CUSTOM_ROOT_CERT_STRING": "[REDACTED]"')
	})

	it('redacts sensitive strings at the public support-log boundary', () => {
		const logger = Object.create(
			CamundaSupportLogger.prototype
		) as CamundaSupportLogger
		Object.assign(logger, {
			enabled: true,
			filepath: '/tmp/camunda-support-logger-redaction-test.log',
		})
		const append = vi
			.spyOn(fs, 'appendFileSync')
			.mockImplementation(() => undefined)

		logger.log(
			'Bearer string-token client_secret=string-secret password=password-secret'
		)

		const output = append.mock.calls.flat().join('\n')
		expect(output).not.toContain('string-token')
		expect(output).not.toContain('string-secret')
		expect(output).not.toContain('password-secret')
	})

	it('redacts complete cookie headers, JSON arrays, and gRPC-propagated token errors', () => {
		const output = safeStringify({
			message:
				'Cookie: session=first-cookie; refresh=second-cookie-secret\n' +
				'{"access_token":["first-token","second-token-secret"]}',
		})
		expect(output).not.toContain('first-cookie')
		expect(output).not.toContain('second-cookie-secret')
		expect(output).not.toContain('first-token')
		expect(output).not.toContain('second-token-secret')

		const propagated =
			'Error requesting token for Client Id zeebe-client: POST ' +
			'https://oauth.example.test/token?client_secret=embedded-secret failed'
		const sanitized = safeStringify({ message: propagated })
		expect(sanitized).not.toContain('embedded-secret')
	})

	it('redacts complete namespaced cookie assignments', () => {
		const output = sanitizeSensitiveString(
			'CAMUNDA__COOKIE=session=first-cookie-secret; refresh=second-cookie-secret\n' +
				'service-cookie: session=third-cookie-secret; custom=fourth-cookie-secret\n' +
				'service_-_cookie=session=fifth-cookie-secret; arbitrary=sixth-cookie-secret\n' +
				'service-cookie=; empty=seventh-cookie-secret\n' +
				'service_cookie: "session=eighth-cookie-secret;\n' +
				'refresh=ninth-cookie-secret"\n' +
				'safe_setting=visible'
		)

		for (const secret of [
			'first-cookie-secret',
			'second-cookie-secret',
			'third-cookie-secret',
			'fourth-cookie-secret',
			'fifth-cookie-secret',
			'sixth-cookie-secret',
			'seventh-cookie-secret',
			'eighth-cookie-secret',
			'ninth-cookie-secret',
		]) {
			expect(output).not.toContain(secret)
		}
		expect(output).toContain('safe_setting=visible')
	})

	it('redacts quoted header values and API keys without redacting prose', () => {
		const output = safeStringify({
			message:
				'{"authorization":"raw-header-token","cookie":"session=quoted-cookie"} ' +
				"{'authorization': 'single-quoted-token'} " +
				'{"client_secret":"before\\"escaped-secret"} ' +
				'x-api-key: header-api-key api_key=query-api-key ' +
				'client_assertion=signed-assertion ' +
				'bearer token-value basic credentials',
			apiKey: 'structured-api-key',
			prose: 'Using basic authentication; refresh: 30s',
		})

		for (const secret of [
			'raw-header-token',
			'quoted-cookie',
			'single-quoted-token',
			'escaped-secret',
			'header-api-key',
			'query-api-key',
			'signed-assertion',
			'structured-api-key',
			'token-value',
			'credentials',
		]) {
			expect(output).not.toContain(secret)
		}
		expect(output).toContain('Using basic authentication; refresh: 30s')
	})

	it('redacts credentials from dotted JSON keys', () => {
		const output = sanitizeSensitiveString(
			'{"oauth.client_secret":"echoed-client-secret",' +
				'"db.password":"echoed-password",' +
				'"service.oauth.client_secret":"nested-echoed-secret",' +
				'"tenant.name":"visible"}'
		)

		for (const secret of [
			'echoed-client-secret',
			'echoed-password',
			'nested-echoed-secret',
		]) {
			expect(output).not.toContain(secret)
		}
		expect(output).toContain('"tenant.name":"visible"')
	})

	it('redacts authentication-prefixed credentials without suppressing Basic prose', () => {
		const output = safeStringify({
			message: [
				'Bearer authentication',
				'Bearer authentication.token',
				'Bearer authentication-secret',
				'Basic authentication.token',
				'Basic authentication-secret',
				'Using basic authentication; refresh: 30s',
			].join('\n'),
		})

		expect(output).not.toContain('Bearer authentication')
		expect(output).not.toContain('authentication.token')
		expect(output).not.toContain('authentication-secret')
		expect(output).toContain('Using basic authentication; refresh: 30s')
	})

	it('redacts URL credentials and query data from error text', () => {
		const output = sanitizeSensitiveString(
			'Request failed for https://api-user:url-password@api.example.test/v1/jobs?access_token=query-token#fragment'
		)

		expect(output).toBe('Request failed for https://api.example.test/v1/jobs')
	})

	it('redacts all userinfo before the last @ in a URL authority', () => {
		const output = sanitizeSensitiveString(
			'Request failed for https://user@name:password@api.example.test/v1/jobs?access_token=query-secret'
		)

		expect(output).toBe('Request failed for https://api.example.test/v1/jobs')
	})

	it('reduces an error to its name, code, and sanitized message', () => {
		const error = Object.assign(
			new Error('Request failed with Bearer message-token'),
			{
				code: 'ERR_TEST',
				options: { headers: { authorization: 'Bearer options-token' } },
			}
		)

		const output = errorForLogging(error)

		expect(output).toBe(
			'Error [ERR_TEST]: Request failed with Bearer [REDACTED]'
		)
		expect(errorForLogging('client_secret=thrown-secret')).toBe(
			'client_secret=[REDACTED]'
		)
	})

	it('does not throw when a non-Error value cannot be converted to a string', () => {
		const nullPrototypeValue: object = Object.create(null)
		const throwingToString = {
			toString() {
				throw new Error('coercion-secret')
			},
		}

		expect(errorForLogging(nullPrototypeValue)).toBe('[Unserializable error]')
		expect(errorForLogging(throwingToString)).toBe('[Unserializable error]')
	})

	it('redacts environment-style credential assignments from error messages', () => {
		const output = errorForLogging(
			new Error(
				'ZEEBE_CLIENT_SECRET=zeebe-secret ' +
					'CAMUNDA_OAUTH_CLIENT_SECRET=camunda-secret ' +
					'client_secret=plain-secret ZEEBE_CLIENT_ID=zeebe-client ' +
					'CAMUNDA__CLIENT_ID=camunda-client'
			)
		)

		expect(output).not.toContain('zeebe-secret')
		expect(output).not.toContain('camunda-secret')
		expect(output).not.toContain('plain-secret')
		expect(output).toContain('ZEEBE_CLIENT_ID=zeebe-client')
		expect(output).toContain('CAMUNDA__CLIENT_ID=camunda-client')
	})

	it('redacts sensitive assignments after repeated namespace separators', () => {
		const output = sanitizeSensitiveString(
			'service-client_secret=single-hyphen-value ' +
				'service--client_secret=double-hyphen-value ' +
				'service_client_secret=single-underscore-value ' +
				'CAMUNDA__CLIENT_SECRET=double-underscore-value ' +
				'CAMUNDA___CLIENT_SECRET=triple-underscore-value ' +
				'service_-_client_secret=mixed-separator-value ' +
				'--secret=option-style-value'
		)

		for (const secret of [
			'single-hyphen-value',
			'double-hyphen-value',
			'single-underscore-value',
			'double-underscore-value',
			'triple-underscore-value',
			'mixed-separator-value',
			'option-style-value',
		]) {
			expect(output).not.toContain(secret)
		}
		expect(output).toContain('CAMUNDA__CLIENT_SECRET=[REDACTED]')
	})

	it.each([
		['an unterminated double-quoted header', '{"authorization":"CANARY_HEADER'],
		['an unterminated single-quoted header', "{'cookie':'a=1; CANARY_COOKIE"],
		[
			'an unterminated double-quoted credential',
			'{"password":"prefix CANARY_PASSWORD',
		],
		[
			'an unterminated single-quoted credential',
			"{'client_secret':'prefix CANARY_SECRET",
		],
		[
			'a private key without an END marker',
			'-----BEGIN PRIVATE KEY-----\nCANARY_PEM_BODY\nMIIEvQ',
		],
		[
			'a private key after a complete one, without an END marker',
			'-----BEGIN PRIVATE KEY-----\nfirst\n-----END PRIVATE KEY-----\n' +
				'ok -----BEGIN RSA PRIVATE KEY-----\nCANARY_RSA_BODY',
		],
	])('redacts %s through the end of truncated input', (_name, input) => {
		const output = sanitizeSensitiveString(input)
		expect(output).not.toMatch(/CANARY|MIIEvQ|first/)
		expect(output).toContain('[REDACTED]')
	})

	it.each([
		[
			'a quoted header array with `]` inside a value',
			'{"cookie":["session=prefix]CANARY_COOKIE"]}',
		],
		[
			'a nested credential array',
			'{"access_token":[["first"],"CANARY_TOKEN"]}',
		],
		['a truncated credential array', '{"password":["a", "CANARY_PW'],
	])('redacts %s through its closing bracket', (_name, input) => {
		const output = sanitizeSensitiveString(input)
		expect(output).not.toMatch(/CANARY|first/)
		expect(output).toContain('[REDACTED]')
	})

	it('ends an array at its own closing bracket', () => {
		expect(
			sanitizeSensitiveString('{"token":["a]",["b"]],"status":"failed"}')
		).toBe('{"token":[REDACTED],"status":"failed"}')
	})

	it.each([
		[
			'a credential-like assignment in a URL authority',
			'GET https://CANARY_USER:password=x@api.example.test/v1/jobs failed',
		],
		[
			'a cookie header with an interior quote',
			'Cookie: session="CANARY_COOKIE"; refresh=CANARY_REFRESH',
		],
		[
			'a cookie header whose value starts with a quote',
			'Cookie: "CANARY_A"; session=CANARY_SESSION',
		],
		[
			'a set-cookie header whose value starts with a quote',
			"Set-Cookie: 'CANARY_A' ; sid=CANARY_SID",
		],
	])('redacts %s', (_name, input) => {
		expect(sanitizeSensitiveString(input)).not.toContain('CANARY')
	})

	it.each([
		[
			'an object-valued credential',
			'{"client_secret": { "value": "CANARY_X" }}',
		],
		['a nested object credential', 'password={"a": {"b": "CANARY_X"}, "c": 1}'],
		['an object holding an array', 'token: {"v": ["a", "CANARY_X"]}'],
		['a truncated object credential', '{"secret": { "value": "CANARY_X'],
		['cookies after an object-valued header', 'Cookie: {"a": 1}; sid=CANARY_X'],
		['an object-valued header', 'cookie: { "a": "x",\n "b": "CANARY_X" }'],
	])('redacts %s through its closing brace', (_name, input) => {
		const output = sanitizeSensitiveString(input)
		expect(output).not.toContain('CANARY')
		expect(output).toContain('[REDACTED]')
	})

	it('ends an object at its own closing brace', () => {
		expect(
			sanitizeSensitiveString(
				'{"client_secret": { "value": "a}", "n": {"x": 1}}, "status":"failed"}'
			)
		).toBe('{"client_secret": [REDACTED], "status":"failed"}')
	})

	it('keeps JSON fields after a quoted cookie value', () => {
		expect(sanitizeSensitiveString('{"cookie":"v","status":"failed"}')).toBe(
			'{"cookie":[REDACTED],"status":"failed"}'
		)
	})

	it('keeps diagnostics after a quoted credential that holds a URL', () => {
		expect(
			sanitizeSensitiveString(
				'password:"https://example.test/?a=b" status=failed requestId=123'
			)
		).toBe('password:[REDACTED] status=failed requestId=123')
	})

	it.each([
		['a long namespace identifier', '', 'a-'],
		['unterminated private-key markers', '', '-----BEGIN PRIVATE KEY-----\n'],
		['unterminated credential arrays', '', 'password:[ x '],
		['repeated quoted credentials', '', 'password:"x '],
		['repeated quoted headers', '', 'cookie:"x '],
		// The key and opening quote once, then one long unterminated value.
		['a long unterminated quoted credential', 'password:"', 'x '],
		['a long unterminated quoted header', 'cookie:"', 'x '],
		['a long unterminated nested array', 'token:[', '["x", '],
		['unterminated credential objects', '', 'password:{ x '],
		['a long unterminated nested object', 'token:{', '{"x": '],
		['a long unterminated mixed nesting', 'secret:', '[{"x": '],
		['quoted headers followed by spaces', '', 'cookie:"x"   '],
		['quoted headers followed by cookies', '', 'cookie:"x"; a=1 '],
	])('sanitizes %s in linear time', (_name, prefix, unit) => {
		const input = prefix + unit.repeat(ADVERSARIAL_INPUT_LENGTH / unit.length)
		const start = performance.now()
		sanitizeSensitiveString(input)
		expect(performance.now() - start).toBeLessThan(SANITIZE_BUDGET_MS)
	})
})
