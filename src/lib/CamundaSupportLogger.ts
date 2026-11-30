import fs from 'node:fs'
import * as os from 'node:os'
import path from 'node:path'

import { packageVersion } from '../lib/GetPackageVersion'

import {
	CamundaEnvironmentConfigurator,
	CamundaConfigurationInput,
} from './Configuration'

export class CamundaSupportLogger {
	private static instance: CamundaSupportLogger
	private readonly enabled: boolean | undefined
	private readonly filepath: string

	private constructor(config?: CamundaConfigurationInput) {
		const mergedConfig =
			CamundaEnvironmentConfigurator.mergeConfigWithEnvironment(config || {})
		this.enabled = mergedConfig?.CAMUNDA_SUPPORT_LOG_ENABLED

		const filename =
			mergedConfig?.CAMUNDA_SUPPORT_LOG_FILE_PATH ||
			path.join(process.cwd(), 'camunda-support.log')
		this.filepath = filename

		if (!this.enabled) {
			return
		}

		if (fs.existsSync(this.filepath)) {
			/** Add sequentially increasing numbers to the file name if the file already exists, until we get a unique name */
			let n = 1
			while (fs.existsSync(this.filepath)) {
				this.filepath = `${filename}-${n++}`
			}
		}
		this.log(`********************************************************`, false)
		this.log(
			`Camunda Support Debugging log. You can supply this log to Camunda Technical Support to assist in troubleshooting issues\n`,
			false
		)
		this.log(`* https://camunda.com/services/camunda-success/`, false)
		this.log(`* https://github.com/camunda/camunda-8-js-sdk/issues\n`, false)
		this.log(
			`**WARNING**: This log can contain sensitive application data. Scan it before uploading it to a public site such as GitHub`,
			false
		)
		this.log(
			`********************************************************\n`,
			false
		)

		/** Log Date */
		this.log(`CamundaSupportLogger initialized. Logging to ${this.filepath}\n`)

		/** Log SDK version */
		this.log(`Camunda SDK version: ${packageVersion}\n`, false)
		/** OS information */
		const osInfo = getOSInfo()
		this.log(
			`/** OS Information */\n${JSON.stringify(osInfo, null, 2)}\n`,
			false
		)
		/** Node version */
		const nodeVersion = process.release
		this.log(
			`/** Node Version */\n${JSON.stringify(nodeVersion, null, 2)}\n`,
			false
		)

		/** Log Configuration */
		const sanitizedConfig = safeStringify(mergedConfig)
		this.log(`/** Configuration */\n${sanitizedConfig}\n`, false)
	}

	public static getInstance(): CamundaSupportLogger {
		if (!CamundaSupportLogger.instance) {
			CamundaSupportLogger.instance = new CamundaSupportLogger()
		}
		return CamundaSupportLogger.instance
	}

	public log(
		message: string | number | boolean | object,
		addTimestamp = true
	): void {
		if (!this.enabled) {
			return
		}
		const _message =
			typeof message === 'object'
				? safeStringify(message)
				: typeof message === 'string'
					? sanitizeSensitiveString(message)
					: message

		const logMessage = addTimestamp
			? `[${new Date().toISOString()}]: ${_message}\n`
			: `${_message}\n`
		try {
			// If this is async then messages are written out of order, which doesn't help with debugging
			fs.appendFileSync(this.filepath, logMessage)
		} catch (err) {
			console.error(
				`Failed to write log to ${this.filepath}:`,
				errorForLogging(err)
			)
		}
	}
}

/** Function to get OS information */
function getOSInfo() {
	return {
		platform: os.platform(), // 'darwin', 'win32', 'linux', etc.
		release: os.release(), // OS release version
		type: os.type(), // OS name (e.g., 'Darwin', 'Windows_NT', 'Linux')
		arch: os.arch(), // CPU architecture (e.g., 'x64', 'arm64')
		version: os.version(), // OS version
		hostname: os.hostname(), // Computer hostname
		totalmem: os.totalmem(), // Total memory in bytes
		freemem: os.freemem(), // Free memory in bytes
		cpus: os.cpus().length, // Number of CPU cores
		uptime: os.uptime(), // System uptime in seconds
	}
}

const REDACTED = '[REDACTED]'
// Keys matched exactly (after normalization) because they are too generic to
// match as suffixes.
const SENSITIVE_LOG_KEYS = new Set([
	'cert',
	'certificateauthority',
	'form',
	'json',
	'key',
])
const SENSITIVE_LOG_KEY_SUFFIXES = [
	'accesstoken',
	'apikey',
	'authorization',
	'body',
	'certchain',
	'certificate',
	'certstring',
	'clientassertion',
	'clientsecret',
	'cookie',
	'idtoken',
	'password',
	'passphrase',
	'privatekey',
	'refreshtoken',
	'rootcert',
	'rootcerts',
	'secret',
	'token',
]

function isSensitiveLogKey(key: string) {
	const normalizedKey = key.replace(/[^a-z0-9]/gi, '').toLowerCase()
	return (
		SENSITIVE_LOG_KEYS.has(normalizedKey) ||
		SENSITIVE_LOG_KEY_SUFFIXES.some((suffix) => normalizedKey.endsWith(suffix))
	)
}

function redactPrivateKeyBlocks(value: string) {
	const begin = /-----BEGIN (?:[^-\s]+ )?PRIVATE KEY-----/g
	const end = /-----END (?:[^-\s]+ )?PRIVATE KEY-----/g
	let sanitized = ''
	let copiedThrough = 0
	for (let match = begin.exec(value); match; match = begin.exec(value)) {
		end.lastIndex = begin.lastIndex
		// Without an END after this BEGIN, the input was cut off inside the key
		// (or the marker is stray): redact through the end, so a truncated
		// message cannot leak the key body. No later BEGIN has an END either.
		if (!end.exec(value)) {
			return sanitized + value.slice(copiedThrough, match.index) + REDACTED
		}
		sanitized += value.slice(copiedThrough, match.index) + REDACTED
		copiedThrough = begin.lastIndex = end.lastIndex
	}
	return sanitized + value.slice(copiedThrough)
}

// Keys match after a non-alphanumeric lookbehind (not \b, which never matches
// after `_`), so namespaced keys such as `ZEEBE_CLIENT_SECRET` are covered.
const HEADER_ASSIGNMENT =
	/(?<![a-z0-9])(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)["']?\s*[:=]\s*/gi
const CREDENTIAL_ASSIGNMENT =
	/(?<![a-z0-9])(?:access[_-]?token|api[_-]?key|authorization|client[_-]?assertion|client[_-]?secret|cookie|id[_-]?token|password|passphrase|refresh[_-]?token|secret|token)["']?\s*[:=]\s*/gi
// A quoted value, whose closing quote is optional: a value cut off before it
// is redacted through the end of the input instead of leaking. Header values
// can hold several credentials (`Cookie: a=1; b=2`, even `a="x"; b=2`), so an
// unquoted header value runs to the end of the line, quotes included. A
// quoted header value followed by `;` (`Cookie: "x"; sid=y`) also runs to the
// end of the line, while a JSON value (`"cookie":"v","x":1`) stops at its quote.
const QUOTED_VALUE = String.raw`"(?:[^"\\]|\\[^])*"?|'(?:[^'\\]|\\[^])*'?`
const HEADER_VALUE = new RegExp(
	`(?:${QUOTED_VALUE})(?:[ \\t]*;[^\\n]*)?|[^\\n]*`,
	'y'
)
const CREDENTIAL_VALUE = new RegExp(`${QUOTED_VALUE}|[^\\s&,;}]+`, 'y')

/**
 * End of the array or object that starts at `start`: quote- and
 * nesting-aware, so a `]` or `}` inside a string or a nested value does not
 * end it, and a truncated value runs to the end of the input. One forward scan.
 */
function bracketEnd(value: string, start: number) {
	let depth = 0
	let quote: string | undefined
	for (let i = start; i < value.length; i++) {
		const c = value[i]
		if (quote) {
			if (c === '\\') i++
			else if (c === quote) quote = undefined
		} else if (c === '"' || c === "'") quote = c
		else if (c === '[' || c === '{') depth++
		else if ((c === ']' || c === '}') && --depth === 0) return i + 1
	}
	return value.length
}

/**
 * Redacts the value of every `key: value` assignment matched by `assignment`.
 * Scanning resumes after each redacted value, so the work stays linear.
 */
function redactAssignments(
	value: string,
	assignment: RegExp,
	valuePattern: RegExp
) {
	let sanitized = ''
	let copiedThrough = 0
	assignment.lastIndex = 0
	for (
		let match = assignment.exec(value);
		match;
		match = assignment.exec(value)
	) {
		const start = assignment.lastIndex
		valuePattern.lastIndex = start
		const found = valuePattern.exec(value)
		let end = found ? start + found[0].length : start
		// A bracketed value ends at its own closing bracket, but never before
		// the value pattern's end (a header still runs to the end of its line).
		if (value[start] === '[' || value[start] === '{') {
			end = Math.max(end, bracketEnd(value, start))
		}
		if (end === start) continue
		sanitized += value.slice(copiedThrough, start) + REDACTED
		copiedThrough = end
		assignment.lastIndex = Math.max(end, start + 1)
	}
	return sanitized + value.slice(copiedThrough)
}

export function sanitizeSensitiveString(value: string) {
	// Userinfo first: an assignment inside it (`https://user:password=x@host`)
	// would otherwise consume the `@` and leave the user name in place. Starts
	// only at a scheme boundary and stops at quotes, so it stays linear and
	// keeps quoted-value boundaries intact.
	const withoutUserinfo = redactPrivateKeyBlocks(value).replace(
		/(?<![a-z0-9+.-])([0-9+.-]*)([a-z][a-z0-9+.-]*:\/\/)[^/?#\s"']*@/gi,
		'$1$2'
	)
	const withoutHeaders = redactAssignments(
		withoutUserinfo,
		HEADER_ASSIGNMENT,
		HEADER_VALUE
	)
	// Keep the prose "basic authentication"; redact any other credential.
	// Runs before credential assignments, so `token: Bearer x` loses `x` too.
	const withoutSchemes = withoutHeaders.replace(
		/\b(Basic|Bearer)\s+([A-Za-z0-9._~+/=-]+)/gi,
		(match, scheme: string, credential: string) =>
			scheme.toLowerCase() === 'basic' &&
			credential.toLowerCase() === 'authentication'
				? match
				: `${scheme} ${REDACTED}`
	)
	// Credentials before URLs: rewriting a URL inside a quoted credential would
	// drop its closing quote, and the value would then run to the end.
	return (
		redactAssignments(withoutSchemes, CREDENTIAL_ASSIGNMENT, CREDENTIAL_VALUE)
			// Start only at a scheme boundary to stay linear; strip query and fragment.
			.replace(
				/(?<![a-z0-9+.-])([0-9+.-]*)([a-z][a-z0-9+.-]*:\/\/)([^/?#\s]*@)?([^\s?#]+)(\?[^\s#]*)?(#[^\s]*)?/gi,
				(_match, prefix, protocol, _userinfo, path) =>
					`${prefix}${protocol}${path}`
			)
	)
}

/**
 * Use this instead of passing a whole error to a logger. HTTP errors carry
 * request options (authorization headers, request bodies, TLS keys), which
 * loggers serialize. Enforced by `no-restricted-syntax` in .eslintrc.json.
 */
export function errorForLogging(error: unknown): string {
	try {
		if (!(error instanceof Error)) {
			return sanitizeSensitiveString(String(error))
		}
		const code = (error as { code?: unknown }).code
		return sanitizeSensitiveString(
			`${error.name}${code === undefined ? '' : ` [${code}]`}: ${error.message}`
		)
	} catch {
		// Thrown values can have hostile or missing string-coercion methods.
		return '[Unserializable error]'
	}
}

export function redactUrlForLogging(url: URL | string | undefined) {
	if (!url) {
		return undefined
	}
	try {
		const parsed = new URL(url.toString())
		parsed.username = ''
		parsed.password = ''
		parsed.search = ''
		parsed.hash = ''
		return parsed.toString()
	} catch {
		return sanitizeSensitiveString(url.toString())
	}
}

/** Safe stringify to deal with circular JSON */
function safeStringifyReplacer(seen) {
	return function (key, value) {
		if (isSensitiveLogKey(key)) {
			return REDACTED
		}

		// Handle objects with a custom `.toJSON()` method.
		if (typeof value?.toJSON === 'function') {
			value = value.toJSON()
		}

		if (typeof value === 'string') {
			return sanitizeSensitiveString(value)
		}

		if (!(value !== null && typeof value === 'object')) {
			return value
		}

		if (seen.has(value)) {
			return '[Circular]'
		}

		seen.add(value)

		const newValue = Array.isArray(value) ? [] : {}

		for (const [key2, value2] of Object.entries(value)) {
			newValue[key2] = safeStringifyReplacer(seen)(key2, value2)
		}

		seen.delete(value)

		return newValue
	}
}

export default function safeStringify(
	object,
	{ indentation } = { indentation: 2 }
) {
	const seen = new WeakSet()
	return JSON.stringify(object, safeStringifyReplacer(seen), indentation)
}
