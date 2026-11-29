import { debug } from 'debug'

import { HttpClient, http } from '../../lib/HttpClient'
import {
	beforeCallHook,
	CamundaEnvironmentConfigurator,
	CamundaConfigurationInput,
	GetCustomCertificateBuffer,
	gotBeforeErrorHook,
	GotRetryConfig,
} from '../../lib'
import { Secret, revealSecret, toSecret } from '../../lib/Secret'
import { IHeadersProvider } from '../index'

import { TokenGrantAudienceType } from './IHeadersProvider'
import { TokenRequestError } from './TokenRequestError'

const trace = debug('camunda:cookie-auth')
/**
 * The `CookieAuthProvider` is an implementation of {@link IHeadersProvider} that
 * supports the [authentication used in C8run 8.7](https://docs.camunda.io/docs/apis-tools/camunda-api-rest/camunda-api-rest-authentication/#authentication-via-cookie-c8run-only).
 * It retrieves a cookie from the C8run login endpoint, and passes it in the
 * `cookie` header for subsequent requests.
 *
 * It does not handle token expiration or renewal. The cookie may be reset
 * manually by calling the `setToken` method.
 */
export class CookieAuthProvider implements IHeadersProvider {
	rest: Promise<HttpClient>
	cookie?: string
	username: string
	readonly #password: Secret | undefined
	authUrl: string

	constructor(options?: { config?: CamundaConfigurationInput }) {
		const config = CamundaEnvironmentConfigurator.mergeConfigWithEnvironment(
			options?.config ?? {}
		)

		this.authUrl = config.CAMUNDA_COOKIE_AUTH_URL
		this.username = config.CAMUNDA_COOKIE_AUTH_USERNAME
		this.#password = toSecret(config.CAMUNDA_COOKIE_AUTH_PASSWORD)

		this.rest = GetCustomCertificateBuffer(config).then(
			(certificateAuthority) =>
				http.extend({
					retry: GotRetryConfig,
					https: {
						certificateAuthority,
					},
					handlers: [beforeCallHook],
					hooks: {
						beforeError: [gotBeforeErrorHook(config)],
					},
				})
		)
	}

	public async getHeaders(audienceType: TokenGrantAudienceType) {
		trace(`Token request for ${audienceType}`)
		if (!this.cookie) {
			// Boundary: the password goes in the form body, never the URL, and
			// failures leave as a TokenRequestError with no reference to the
			// request. See https://github.com/camunda/camunda-8-js-sdk/issues/917
			this.cookie = await this.rest
				.then((rest) =>
					rest.post(this.authUrl, {
						form: {
							username: this.username,
							password: revealSecret(this.#password) ?? '',
						},
					})
				)
				.then((response) => response.headers['set-cookie']?.[0].split(';')[0])
				.catch((e) => {
					throw TokenRequestError.from(e, 'Error logging in with cookie auth', [
						revealSecret(this.#password),
					])
				})
		}
		return { cookie: this.cookie! }
	}

	/**
	 * Forces a new login by resetting the cookie.
	 * This method is useful for scenarios where the cookie has expired
	 * or when you want to refresh the authentication.
	 * It will reset the cookie to undefined, which will trigger a new login
	 * the next time the getToken method is called.
	 */
	public async setToken() {
		this.cookie = undefined // Reset the cookie to force a new login
		trace('Cookie reset')
	}
}
