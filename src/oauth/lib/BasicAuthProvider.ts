import debug from 'debug'

import {
	CamundaEnvironmentConfigurator,
	CamundaConfigurationInput,
	RequireConfiguration,
} from '../../lib'
import { Secret, toSecret } from '../../lib/Secret'

import { IHeadersProvider, TokenGrantAudienceType } from './IHeadersProvider'

const trace = debug('camunda:oauth')

/**
 * The `BasicAuthProvider` class is an implementation of {@link IHeadersProvider}
 * that uses basic authentication. This class is responsible for providing
 * the Basic authorization header to the SDK for all requests.
 */
export class BasicAuthProvider implements IHeadersProvider {
	private username: string | undefined
	readonly #password: Secret
	constructor(options?: { config?: CamundaConfigurationInput }) {
		const config = CamundaEnvironmentConfigurator.mergeConfigWithEnvironment(
			options?.config ?? {}
		)
		this.username = RequireConfiguration(
			config.CAMUNDA_BASIC_AUTH_USERNAME,
			'CAMUNDA_BASIC_AUTH_USERNAME'
		)
		this.#password = RequireConfiguration(
			toSecret(config.CAMUNDA_BASIC_AUTH_PASSWORD),
			'CAMUNDA_BASIC_AUTH_PASSWORD'
		)
	}
	getHeaders(audience: TokenGrantAudienceType) {
		trace(`Requesting token for audience ${audience}`)
		const token = Buffer.from(
			`${this.username}:${this.#password.reveal()}`
		).toString('base64')
		return Promise.resolve({ authorization: `Basic ${token}` })
	}
}
