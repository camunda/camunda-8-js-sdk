import { sanitizeSensitiveString } from '../../lib/CamundaSupportLogger'

/**
 * The only error a credential-carrying request (OAuth token request, cookie
 * login) may throw.
 *
 * HTTP client errors keep a reference to the request options, and with them
 * the request body or URL that holds the credential. This error is built from
 * an allowlist of fields copied from the original, after sanitising. It has
 * no `cause` and no reference to the original error, request or response.
 *
 * Design: https://github.com/camunda/camunda-8-js-sdk/issues/917 (part 2)
 */
export class TokenRequestError extends Error {
	override readonly name = 'TokenRequestError'
	/** HTTP status of the response, if there was one. */
	readonly statusCode?: number
	/** Error code of a network-level failure, for example ECONNREFUSED. */
	readonly code?: string
	/** OAuth `error` field of the response, if it had one. */
	readonly error?: string
	/** OAuth `error_description` field of the response, if it had one. */
	readonly errorDescription?: string

	constructor(
		message: string,
		fields: {
			statusCode?: number
			code?: string
			error?: string
			errorDescription?: string
			/**
			 * Credential values sent in the request. A server can echo them back
			 * in its error text, and they have no recognisable shape, so every
			 * retained string is scrubbed of them (raw and URL-encoded forms).
			 */
			redact?: readonly (string | undefined)[]
		} = {}
	) {
		const scrub = redactor(fields.redact)
		super(scrub(message))
		const clean = (v?: string) =>
			v === undefined ? undefined : sanitizeSensitiveString(scrub(String(v)))
		this.statusCode = fields.statusCode
		this.code = clean(fields.code)
		this.error = clean(fields.error)
		this.errorDescription = clean(fields.errorDescription)
	}

	/**
	 * Builds an error from an OAuth error body (RFC 6749 section 5.2) that came
	 * back with a success status. The server-supplied fields are scrubbed of
	 * credential values before they are sanitised: a sanitiser rewrite inside a
	 * secret would leave a fragment that no longer matches a needle.
	 */
	static fromOAuthError(
		prefix: string,
		body: { error?: unknown; error_description?: unknown },
		redact: readonly (string | undefined)[] = []
	): TokenRequestError {
		const scrub = redactor(redact)
		const clean = (v: unknown) => sanitizeSensitiveString(scrub(String(v)))
		return new TokenRequestError(
			`${prefix}: ${clean(body.error)} - ${clean(body.error_description)}`,
			{
				error: body.error === undefined ? undefined : String(body.error),
				errorDescription:
					body.error_description === undefined
						? undefined
						: String(body.error_description),
				redact,
			}
		)
	}

	/**
	 * Builds a clean error from whatever the request threw. Reads only the
	 * fields listed here; everything else on the original is dropped.
	 */
	static from(
		e: unknown,
		context: string,
		redact: readonly (string | undefined)[] = []
	): TokenRequestError {
		if (e instanceof TokenRequestError) {
			// Errors thrown inside the boundary are already clean; add the
			// context (for example the client id) and keep their fields.
			return e.message.startsWith(context)
				? e
				: new TokenRequestError(`${context}: ${e.message}`, {
						statusCode: e.statusCode,
						code: e.code,
						error: e.error,
						errorDescription: e.errorDescription,
						redact,
					})
		}
		const original = (e ?? {}) as {
			message?: unknown
			code?: unknown
			statusCode?: unknown
			response?: { statusCode?: unknown; body?: unknown }
		}
		const statusCode = asNumber(
			original.response?.statusCode ?? original.statusCode
		)
		const code =
			typeof original.code === 'string' &&
			/^[A-Z][A-Z0-9_]+$/.test(original.code)
				? original.code
				: undefined
		// Redact before any sanitising or truncation: a cut or rewrite inside a
		// secret would leave a fragment that no longer matches a needle.
		const scrub = redactor(redact)
		const { error, errorDescription } = oauthError(
			original.response?.body,
			scrub
		)
		const reason =
			statusCode !== undefined
				? `HTTP ${statusCode}${
						error ? ` ${sanitizeSensitiveString(error)}` : ''
					}${
						errorDescription
							? `: ${sanitizeSensitiveString(errorDescription)}`
							: ''
					}`
				: (code ??
					(e instanceof Error && e.name === 'SyntaxError'
						? 'response is not valid JSON'
						: e instanceof Error
							? sanitizeSensitiveString(firstLine(scrub(e.message)))
							: 'unknown error'))
		return new TokenRequestError(`${context}: ${reason}`, {
			statusCode,
			code,
			error,
			errorDescription,
			redact,
		})
	}
}

/** How many times a secret may have been JSON-escaped and still be redacted. */
const JSON_ESCAPE_DEPTH = 3

/**
 * Every form in which a credential sent in a request can come back: raw,
 * URL-encoded, form-encoded, and each of those JSON-escaped up to
 * `JSON_ESCAPE_DEPTH` times. Longest first, so a raw value is not
 * half-replaced inside its encoded form.
 */
export function secretForms(
	secrets: readonly (string | undefined)[] = []
): string[] {
	return [...taggedSecretForms(secrets).keys()]
}

/**
 * The forms of `secretForms`, longest first, each mapped to whether it is
 * encoded: derived from the URL- or form-encoded secret, where every `%`
 * starts an escape. Forms derived from the raw secret (the raw value and its
 * JSON-escaped variants) are not, since JSON escaping leaves a literal `%`
 * untouched. A string reached both ways counts as raw, so it matches exactly.
 */
function taggedSecretForms(
	secrets: readonly (string | undefined)[]
): Map<string, boolean> {
	const needles = new Map<string, boolean>()
	const add = (form: string, encoded: boolean) =>
		needles.set(form, (needles.get(form) ?? true) && encoded)
	for (const s of secrets) {
		if (!s) continue
		const base = [
			[s, false],
			[encodeURIComponent(s), true],
			[new URLSearchParams({ x: s }).toString().slice(2), true],
		] as const
		for (const [form, encoded] of base) {
			add(form, encoded)
			// JSON-escaped forms (`\"`, `\\`, control characters), as in an OAuth
			// error field or a message that embeds JSON, escaped repeatedly up to a
			// fixed depth. Each level also has the variant with `/` escaped as
			// `\/`, which some JSON encoders emit.
			// Both variants are carried into the next level, so a value escaped
			// with `\/` and then re-escaped is still found (at most 2^depth
			// variants per form).
			let level = [form]
			for (let depth = 0; depth < JSON_ESCAPE_DEPTH; depth++) {
				const next = new Set<string>()
				for (const v of level) {
					const escaped = JSON.stringify(v).slice(1, -1)
					next.add(escaped)
					next.add(escaped.replace(/\//g, '\\/'))
				}
				for (const v of next) add(v, encoded)
				level = [...next]
			}
		}
	}
	return new Map([...needles].sort(([a], [b]) => b.length - a.length))
}

const escapeRegExp = (text: string) =>
	text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * A pattern matching every form of the secrets. Percent escapes are
 * case-insensitive (`%2F` and `%2f` decode alike) and servers may echo either
 * case, so in the encoded forms their hex digits match in any case. The raw
 * secret and its JSON-escaped forms, and every other character, still match
 * exactly: a literal `%2F` in a raw secret is credential text, not an escape.
 * In an encoded form every `%` starts an escape, since a literal `%` is itself
 * encoded as `%25`. Longest form first, as in `secretForms`.
 */
function secretPattern(
	secrets: readonly (string | undefined)[],
	flags: string
): RegExp | undefined {
	const forms = taggedSecretForms(secrets)
	if (forms.size === 0) return undefined
	const source = [...forms]
		.map(([form, encoded]) =>
			!encoded
				? escapeRegExp(form)
				: form
						.split(/(%[0-9A-F]{2})/)
						.map((part, i) =>
							i % 2 === 1
								? `%${[...part.slice(1)]
										.map((d) =>
											/[A-F]/.test(d) ? `[${d}${d.toLowerCase()}]` : d
										)
										.join('')}`
								: escapeRegExp(part)
						)
						.join('')
		)
		.join('|')
	return new RegExp(source, flags)
}

/** True if `text` contains any form of any of the secrets. */
export function containsSecret(
	text: string,
	secrets: readonly (string | undefined)[]
): boolean {
	return secretPattern(secrets, '')?.test(text) ?? false
}

/**
 * Redacts the union of every match of every form, so overlapping secrets
 * (`abcdef` and `defghi` in `abcdefghi`) are both removed. A lookahead finds
 * the longest form starting at each position, overlaps included.
 */
function redactor(secrets: readonly (string | undefined)[] = []) {
	const pattern = secretPattern(secrets, '')
	if (!pattern) return (text: string) => text
	const anyStart = new RegExp(`(?=(${pattern.source}))`, 'g')
	return (text: string) => {
		let result = ''
		let copiedThrough = 0
		let coveredTo = -1
		for (const m of text.matchAll(anyStart)) {
			const start = m.index ?? 0
			const end = start + m[1].length
			if (start > coveredTo) {
				if (coveredTo >= 0) result += '***'
				result += text.slice(copiedThrough, start)
				coveredTo = end
			} else coveredTo = Math.max(coveredTo, end)
			copiedThrough = coveredTo
		}
		if (coveredTo >= 0) result += '***'
		return result + text.slice(copiedThrough)
	}
}

function asNumber(v: unknown) {
	return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined
}

function firstLine(s: string) {
	return s.split('\n')[0].slice(0, 200)
}

/** Reads only the standard OAuth error fields (RFC 6749 section 5.2) from a response body. */
function oauthError(
	body: unknown,
	scrub: (text: string) => string
): {
	error?: string
	errorDescription?: string
} {
	if (typeof body !== 'string' || body.length === 0) {
		return {}
	}
	try {
		const parsed = JSON.parse(body) as Record<string, unknown>
		const pick = (k: string) =>
			typeof parsed?.[k] === 'string'
				? firstLine(scrub(parsed[k] as string))
				: undefined
		return {
			error: pick('error'),
			errorDescription: pick('error_description'),
		}
	} catch {
		return {}
	}
}
