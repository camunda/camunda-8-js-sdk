import { createHmac, randomBytes } from 'crypto'

/**
 * An opaque holder for a credential (client secret, password, bearer token).
 *
 * The value is stored in a runtime-private field, so inspection, spread,
 * enumeration, serialisation and string conversion cannot reach it. Every
 * default rendering returns `[REDACTED]`. The only way to read the value is
 * {@link Secret.reveal}. ESLint allows that call only where the credential
 * goes out on the wire or is hashed (see `.eslintrc.json`).
 *
 * Design: https://github.com/camunda/camunda-8-js-sdk/issues/917
 */
export class Secret {
	static readonly REDACTED = '[REDACTED]'

	readonly #value: string

	constructor(value: string) {
		this.#value = value
		Object.freeze(this)
	}

	/** Returns the plain value. Use only where the credential is sent or hashed. */
	reveal(): string {
		return this.#value
	}

	toString(): string {
		return Secret.REDACTED
	}

	toJSON(): string {
		return Secret.REDACTED
	}

	[Symbol.toPrimitive](): string {
		return Secret.REDACTED
	}

	[Symbol.for('nodejs.util.inspect.custom')](): string {
		return `Secret(${Secret.REDACTED})`
	}
}

/**
 * Wraps a credential in a {@link Secret}. Empty values (an empty string or a
 * `Secret` holding an empty string) and undefined become undefined, so an
 * empty credential is treated as absent in either form.
 */
export function toSecret(value: string | Secret | undefined | null) {
	if (value instanceof Secret) {
		return value.reveal() === '' ? undefined : value
	}
	if (value === undefined || value === null || value === '') {
		return undefined
	}
	return new Secret(String(value))
}

/**
 * The configuration keys that hold credentials. These are wrapped in a
 * {@link Secret} when configuration is read, so no plain copy is kept on a
 * config object.
 */
export const SECRET_CONFIG_KEYS = [
	'ZEEBE_CLIENT_SECRET',
	'CAMUNDA_CONSOLE_CLIENT_SECRET',
	'CAMUNDA_OAUTH_TOKEN',
	'CAMUNDA_BASIC_AUTH_PASSWORD',
	'CAMUNDA_COOKIE_AUTH_PASSWORD',
] as const

export type SecretConfigKey = (typeof SECRET_CONFIG_KEYS)[number]

/**
 * A credential after wrapping: a non-empty {@link Secret}, the explicit-clear
 * sentinel `''`, or undefined.
 */
export type WrappedSecret = Secret | '' | undefined

/** `T` with every credential key typed as a {@link WrappedSecret}. */
export type WrappedSecretConfig<T> = {
	[K in keyof T]: K extends SecretConfigKey ? WrappedSecret : T[K]
}

/**
 * Returns a shallow copy of `config` with every credential key wrapped in a
 * {@link Secret}. An explicit empty value (`''` or an empty `Secret`) becomes
 * the sentinel `''`: it holds no credential, and a later merge with the
 * environment cannot restore a value the caller cleared.
 */
export function wrapSecretConfig<T extends object>(
	config: T
): WrappedSecretConfig<T> {
	const out = { ...config } as Record<string, unknown>
	for (const key of SECRET_CONFIG_KEYS) {
		if (!(key in out)) {
			continue
		}
		const value = out[key]
		if (value === '' || (value instanceof Secret && value.reveal() === '')) {
			out[key] = ''
		} else {
			out[key] = toSecret(value as string | Secret | undefined)
		}
	}
	return out as WrappedSecretConfig<T>
}

/**
 * Returns the plain value of a credential, accepting either form. Use only
 * where the credential is sent, hashed, or handed to another library that
 * requires a plain string.
 */
export function revealSecret(value: string | Secret | undefined | null) {
	if (value instanceof Secret) {
		return value.reveal()
	}
	return value ?? undefined
}

const FINGERPRINT_KEY = randomBytes(32)

/**
 * Returns a non-reversible, per-process fingerprint of a credential (either
 * form), for use in cache identities. Equal credentials give equal
 * fingerprints; the plain value cannot be recovered from it.
 */
export function secretFingerprint(value: string | Secret | undefined | null) {
	if (value === undefined || value === null) {
		return undefined
	}
	const plain = value instanceof Secret ? value.reveal() : String(value)
	return `hmac:${createHmac('sha256', FINGERPRINT_KEY)
		.update(plain)
		.digest('hex')}`
}

/**
 * Returns a shallow copy of `config` with every credential key replaced by
 * its {@link secretFingerprint}, for use as a cache key.
 */
export function fingerprintSecretConfig<T extends object>(config: T) {
	const out = { ...config } as Record<string, unknown>
	for (const key of SECRET_CONFIG_KEYS) {
		if (key in out) {
			out[key] = secretFingerprint(out[key] as string | Secret | undefined)
		}
	}
	return out
}
