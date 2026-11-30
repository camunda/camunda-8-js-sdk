import { createHash, pbkdf2Sync, randomUUID } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import path from 'path'

import { debug } from 'debug'
import { jwtDecode } from 'jwt-decode'

import { HttpClient, http } from '../../lib/HttpClient'
import { getLogger, Logger } from '../../c8/lib/C8Logger'
import {
	beforeCallHook,
	CamundaEnvironmentConfigurator,
	createUserAgentString,
	CamundaConfigurationInput,
	GetCustomCertificateBuffer,
	gotBeforeErrorHook,
	gotBeforeRetryHook,
	GotRetryConfig,
	RequireConfiguration,
} from '../../lib'
import { Secret, revealSecret, toSecret } from '../../lib/Secret'
import { IHeadersProvider, Token, TokenError } from '../index'
import { errorForLogging } from '../../lib/CamundaSupportLogger'

import { HeadersPromise, TokenGrantAudienceType } from './IHeadersProvider'
import {
	CacheDirCheck,
	fileNamePart,
	isSymlink,
	prepareCacheDir,
	readSecureFile,
	writeSecureFile,
} from './SecureFileCache'
import { containsSecret, TokenRequestError } from './TokenRequestError'

const trace = debug('camunda:oauth')

const homedir = os.homedir()
const BACKOFF_TOKEN_ENDPOINT_FAILURE = 1000
const TOKEN_ENDPOINT_REQUEST_TIMEOUT_MS = 30000

/**
 * The `OAuthProvider` class is an implementation of the {@link IHeadersProvider}
 * interface that uses the OAuth 2.0 client credentials grant to authenticate
 * with the Camunda Platform 8 Identity service. It handles token expiration
 * and renewal, and caches tokens in memory and on disk.
 *
 * It is used by the SDK to authenticate with the Camunda Platform 8. You will
 * rarely need to use this class directly, as it is used internally by the SDK.
 *
 * @example
 * ```typescript
 * const authProvider = new OAuthProvider({
 *   config: {
 *     CAMUNDA_OAUTH_URL: 'https://login.cloud.camunda.io/oauth/token',
 *     ZEEBE_CLIENT_ID: 'your-client-id',
 *     ZEEBE_CLIENT_SECRET: 'your-client-secret',
 *   },
 * })
 *
 * const token = await authProvider.getToken('ZEEBE')
 * ```
 */
export class OAuthProvider implements IHeadersProvider {
	private static readonly defaultTokenCache = `${homedir}/.camunda`
	// Track live instances for best-effort in-memory tarpit clearing
	private static instances: OAuthProvider[] = []
	private cacheDir: string
	private authServerUrl: string
	readonly #mTLSPrivateKey: Secret | undefined
	private mTLSCertChain: string | undefined
	private clientId: string | undefined
	readonly #clientSecret: Secret | undefined
	private useFileCache: boolean
	/**
	 * Cache files this instance rejected, by path, with a SHA-256 fingerprint
	 * of the contents it read (undefined when the read itself failed).
	 * A rejected file is never deleted: another process may publish a fresh
	 * token (atomic rename) at any moment, and a delete could remove it. The
	 * file is skipped only while its contents are unchanged; inodes are not
	 * used because a replacement file can reuse a freed inode.
	 */
	private rejectedCacheFiles = new Map<string, string | undefined>()
	public tokenCache: { [key: string]: Token } = {}
	private failed = false
	private failureCount = 0
	private inflightTokenRequests: { [key: string]: HeadersPromise } = {}
	/** Memoized 401 responses for SaaS cooldown buffering */
	private memoized401: {
		[key: string]: { timestamp: number; error: Error }
	} = {}
	/** Persistent tarpit flag files for SaaS 401 (keyed by clientId+secret+audience) */
	private tarpit401: Set<string> = new Set()
	public userAgentString: string
	private scope: string | undefined
	private audienceMap: { [K in TokenGrantAudienceType]: string }
	private consoleClientId: string | undefined
	readonly #consoleClientSecret: Secret | undefined
	private isCamundaSaaS: boolean
	private camundaModelerOAuthAudience: string | undefined
	private refreshWindow: number
	private rest: Promise<HttpClient>
	private log: Logger
	private failOnError: boolean

	/**
	 *
	 * @param dir Optional directory to clear the cache from. If not provided, the default cache directory is used.
	 * @description Clears the OAuth token cache directory. This will remove all cached tokens from the specified directory.
	 */
	public static clearCacheDir(dir?: string) {
		const cacheDir = dir ?? OAuthProvider.defaultTokenCache
		// A symlinked cache dir is resolved by providers, so they keep using the
		// target after the link is gone. Remove the cached tokens from the target
		// too (only our token files: the target may hold unrelated data).
		// Only a missing path or dangling link is ignored; any other failure
		// (e.g. EACCES deleting a token) propagates before the link is removed,
		// so callers never see success while the tokens remain readable.
		const isMissing = (e: unknown) =>
			['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException)?.code ?? '')
		let target: string | undefined
		try {
			if (fs.lstatSync(cacheDir).isSymbolicLink()) {
				target = fs.realpathSync(cacheDir)
			}
		} catch (e) {
			if (!isMissing(e)) throw e
		}
		if (target !== undefined) {
			let files: string[] = []
			try {
				files = fs.readdirSync(target)
			} catch (e) {
				if (!isMissing(e)) throw e
			}
			for (const file of files) {
				if (file.startsWith('oauth-token-') && file.endsWith('.json')) {
					fs.rmSync(path.join(target, file), { force: true })
				}
			}
		}
		if (fs.existsSync(cacheDir) || isSymlink(cacheDir)) {
			fs.rmSync(cacheDir, {
				recursive: true,
				force: true,
			})
		}
	}
	constructor(options?: { config?: CamundaConfigurationInput }) {
		const config = CamundaEnvironmentConfigurator.mergeConfigWithEnvironment(
			options?.config ?? {}
		)
		this.log = getLogger(config)
		this.authServerUrl = RequireConfiguration(
			config.CAMUNDA_OAUTH_URL,
			'CAMUNDA_OAUTH_URL'
		)

		this.clientId = config.ZEEBE_CLIENT_ID
		this.#clientSecret = toSecret(config.ZEEBE_CLIENT_SECRET)
		this.#mTLSPrivateKey = config.CAMUNDA_CUSTOM_PRIVATE_KEY_PATH
			? toSecret(
					fs.readFileSync(config.CAMUNDA_CUSTOM_PRIVATE_KEY_PATH).toString()
				)
			: undefined
		this.mTLSCertChain = config.CAMUNDA_CUSTOM_CERT_CHAIN_PATH
			? fs.readFileSync(config.CAMUNDA_CUSTOM_CERT_CHAIN_PATH).toString()
			: undefined

		this.consoleClientId = config.CAMUNDA_CONSOLE_CLIENT_ID
		this.#consoleClientSecret = toSecret(config.CAMUNDA_CONSOLE_CLIENT_SECRET)

		this.refreshWindow = config.CAMUNDA_OAUTH_TOKEN_REFRESH_THRESHOLD_MS

		// https://github.com/camunda/camunda-8-js-sdk/issues/605
		// The SaaS token endpoint returns successive 401 responses after a 30s cooldown now. So we turn off token endpoint backoff when
		// running against SaaS unless the user explicitly turns it on. Otherwise, the token endpoint backoff is enabled by default for Self-Managed
		// to prevent DDOS of the endpoint by misconfigured workers.
		this.failOnError =
			config.CAMUNDA_OAUTH_FAIL_ON_ERROR ??
			OAuthProvider.isSaaSUrl(config.CAMUNDA_OAUTH_URL)

		if (!this.clientId && !this.consoleClientId) {
			throw new Error(
				`You need to supply a value for at at least one of ZEEBE_CLIENT_ID or CAMUNDA_CONSOLE_CLIENT_ID`
			)
		}
		if (!this.#clientSecret && !this.#consoleClientSecret) {
			throw new Error(
				`You need to supply a value for at least one of ZEEBE_CLIENT_SECRET or CAMUNDA_CONSOLE_CLIENT_SECRET`
			)
		}

		if (
			!(
				(!!this.clientId && !!this.#clientSecret) ||
				(!!this.consoleClientId && !!this.#consoleClientSecret)
			)
		) {
			throw new Error('You need to supply both a client ID and a client secret')
		}
		this.rest = GetCustomCertificateBuffer(config).then(
			(certificateAuthority) =>
				http.extend({
					retry: GotRetryConfig,
					timeout: {
						request: TOKEN_ENDPOINT_REQUEST_TIMEOUT_MS,
					},
					https: {
						certificateAuthority,
					},
					handlers: [beforeCallHook],
					hooks: {
						beforeError: [gotBeforeErrorHook(config)],
						beforeRetry: [gotBeforeRetryHook],
					},
				})
		)

		this.scope = config.CAMUNDA_TOKEN_SCOPE
		this.useFileCache = !config.CAMUNDA_TOKEN_DISK_CACHE_DISABLE
		this.cacheDir =
			config.CAMUNDA_TOKEN_CACHE_DIR ?? OAuthProvider.defaultTokenCache

		this.userAgentString = createUserAgentString(config)

		/**
		 * CAMUNDA_MODELER_OAUTH_AUDIENCE is optional, and only needed if the Modeler is running on Self-Managed
		 * and needs an audience. If it is not set, we will not include an audience in the token request.
		 */
		this.audienceMap = {
			OPERATE: config.CAMUNDA_OPERATE_OAUTH_AUDIENCE,
			ZEEBE: config.CAMUNDA_ZEEBE_OAUTH_AUDIENCE ?? config.ZEEBE_TOKEN_AUDIENCE,
			OPTIMIZE: config.CAMUNDA_OPTIMIZE_OAUTH_AUDIENCE,
			TASKLIST: config.CAMUNDA_TASKLIST_OAUTH_AUDIENCE,
			CONSOLE: config.CAMUNDA_CONSOLE_OAUTH_AUDIENCE,
			MODELER: config.CAMUNDA_MODELER_OAUTH_AUDIENCE!,
		}

		this.camundaModelerOAuthAudience = config.CAMUNDA_MODELER_OAUTH_AUDIENCE

		if (this.useFileCache) {
			let check: CacheDirCheck
			try {
				check = prepareCacheDir(this.cacheDir)
				if (check.safe) {
					// Probe that the directory is writable, the same way tokens are written.
					const probe = `${randomUUID()}.tmp`
					writeSecureFile(check.dir, probe, 'test')
					fs.unlinkSync(path.join(check.dir, probe))
				}
			} catch (e) {
				throw new Error(
					`FATAL: Cannot write to OAuth cache dir ${this.cacheDir}\n` +
						'If you are running on AWS Lambda, set the HOME environment variable of your lambda function to /tmp\n'
				)
			}
			if (check.safe) {
				this.cacheDir = check.dir
			} else {
				// Another local user could read or plant tokens there (#925).
				this.useFileCache = false
				this.log.warn(
					`OAuth token disk cache disabled: cache dir ${this.cacheDir} is not safe because ${check.reason}. ` +
						'Tokens are cached in memory only. Use a directory only the current user can access (mode 0700), or set CAMUNDA_TOKEN_DISK_CACHE_DISABLE=true.'
				)
			}
		}

		this.isCamundaSaaS = OAuthProvider.isSaaSUrl(this.authServerUrl)

		// Load any existing tarpit files (persistent 401 memoization)
		if (this.useFileCache) {
			try {
				const files = fs.readdirSync(this.cacheDir)
				for (const f of files) {
					if (f.startsWith('oauth-401-tarpit-')) {
						this.tarpit401.add(path.join(this.cacheDir, f))
					}
				}
			} catch (_) {
				/* ignore */
			}
		}
		// Register instance for static clear401Tarpit cleanup
		OAuthProvider.instances.push(this)
	}

	public async getHeaders(audienceType: TokenGrantAudienceType) {
		trace(`Token request for ${audienceType}`)
		// We use the Console credential set if it we are requesting from
		// the SaaS OAuth endpoint, and it is a Modeler or Admin Console token.
		// Otherwise we use the application credential set, unless a Console credential set exists.
		// See: https://github.com/camunda/camunda-8-js-sdk/issues/60
		const requestingFromSaaSConsole =
			this.isCamundaSaaS &&
			(audienceType === 'CONSOLE' || audienceType === 'MODELER')

		const clientIdToUse = requestingFromSaaSConsole
			? RequireConfiguration(this.consoleClientId, 'CAMUNDA_CONSOLE_CLIENT_ID')
			: RequireConfiguration(this.clientId, 'ZEEBE_CLIENT_ID')

		const clientSecretToUse = requestingFromSaaSConsole
			? RequireConfiguration(
					this.#consoleClientSecret,
					'CAMUNDA_CONSOLE_CLIENT_SECRET'
				)
			: RequireConfiguration(this.#clientSecret, 'ZEEBE_CLIENT_SECRET')

		const key = this.getCacheKey(clientIdToUse, audienceType)

		if (this.tokenCache[key]) {
			const token = this.tokenCache[key]
			// check expiry and evict in-memory and file cache if expired
			if (this.isExpired(token)) {
				this.evictFromMemoryCache(audienceType, clientIdToUse)
				trace(`In-memory token ${token.audience} is expired`)
			} else {
				trace(`Using in-memory cached token ${token.audience}`)
				return this.addBearer(this.tokenCache[key].access_token)
			}
		}
		if (this.useFileCache) {
			const cachedToken = this.retrieveFromFileCache(
				clientIdToUse,
				audienceType
			)
			if (cachedToken) {
				// check expiry and evict in-memory and file cache if expired
				if (this.isExpired(cachedToken)) {
					this.evictFromFileCache({ audienceType, clientId: clientIdToUse })
					trace(`File cached token ${cachedToken.audience} is expired`)
				} else {
					trace(`Using file cached token ${cachedToken.audience}`)
					return this.addBearer(cachedToken.access_token)
				}
			}
		}

		// Persistent tarpit check (SaaS 401 permanent memoization)
		const tarpitFile = this.getTarpitFilePath({
			clientId: clientIdToUse,
			clientSecret: clientSecretToUse,
			audienceType,
		})
		if (this.isCamundaSaaS && this.isTarpitted(tarpitFile)) {
			throw new Error(
				`401 Unauthorized (tarpit) for clientId ${clientIdToUse}. Persistent memoization in effect. Clear with OAuthProvider.clear401Tarpit().`
			)
		}

		// Legacy in-memory cooldown memoization (will be deprecated by tarpit behaviour)
		const credentialKey = this.getCredentialAudienceKey({
			clientId: clientIdToUse,
			audienceType,
		})
		const memo = this.memoized401[credentialKey]
		if (memo) {
			const now = Date.now()
			if (now - memo.timestamp < OAuthProvider.SAAS_401_COOLDOWN_MS) {
				// Within cooldown window: surface cached error without hitting endpoint
				throw memo.error
			} else {
				// Expired memoization; remove and continue to request
				delete this.memoized401[credentialKey]
			}
		}

		if (!this.inflightTokenRequests[credentialKey]) {
			this.inflightTokenRequests[credentialKey] = new Promise(
				(resolve, reject) => {
					const failureBackoff = Math.min(
						BACKOFF_TOKEN_ENDPOINT_FAILURE * this.failureCount,
						15000
					)
					const delay = this.failOnError ? 0 : this.failed ? failureBackoff : 0

					if (this.failed) {
						this.log.warn(
							`Backing off token endpoint due to previous failure. Requesting token in ${failureBackoff}ms...`
						)
					}
					setTimeout(() => {
						this.makeDebouncedTokenRequest({
							audienceType,
							clientIdToUse,
							clientSecretToUse,
						})
							.then((res) => {
								// Successful token acquisition clears any memoized 401 for this credential/audience
								delete this.memoized401[credentialKey]
								this.failed = false
								this.failureCount = 0
								delete this.inflightTokenRequests[credentialKey]
								resolve(res)
							})
							.catch((e) => {
								// Permanent tarpit SaaS 401 responses; create persistent file & suppress backoff
								if (this.isCamundaSaaS && this.is401Error(e)) {
									try {
										this.createTarpitFile({
											clientId: clientIdToUse,
											clientSecret: clientSecretToUse,
											audienceType,
											reason: e.message,
										})
									} catch (_) {
										/* ignore file write errors */
									}
									this.memoized401[credentialKey] = {
										timestamp: Date.now(),
										error: e,
									}
									// Suppress token endpoint backoff/failure counters for permanent SaaS 401 responses.
									// This ensures we do not apply retry delays for credentials that are permanently invalid.
									this.failed = false
									delete this.inflightTokenRequests[credentialKey]
									return reject(e)
								}
								if (!this.failOnError) {
									this.failureCount++
									this.failed = true
								}
								delete this.inflightTokenRequests[credentialKey]
								reject(e)
							})
					}, delay)
				}
			)
		}
		return this.inflightTokenRequests[credentialKey]
	}

	public flushMemoryCache() {
		this.tokenCache = {}
	}

	public flushFileCache() {
		if (!this.useFileCache) {
			return
		}
		try {
			fs.readdirSync(this.cacheDir)
				.filter(
					(file) => file.startsWith('oauth-token-') && file.endsWith('.json')
				)
				.forEach((file) => {
					const filePath = path.join(this.cacheDir, file)
					try {
						fs.unlinkSync(filePath)
					} catch (e) {
						const err = e as NodeJS.ErrnoException
						if (err.code !== 'ENOENT') {
							this.log.warn(`Failed to delete token cache file ${filePath}`)
							this.log.warn(errorForLogging(err))
						}
					}
				})
		} catch (e) {
			const err = e as NodeJS.ErrnoException
			if (err.code !== 'ENOENT') {
				this.log.warn(`Failed to list OAuth token cache dir ${this.cacheDir}`)
				this.log.warn(errorForLogging(err))
			}
		}
	}

	/** Camunda SaaS needs an audience for a Modeler token request, and Self-Managed does not. */
	private addAudienceIfNeeded(audienceType: TokenGrantAudienceType) {
		/** If we are running on Self-Managed (ie: not Camunda SaaS), and no explicit audience was set,
		 * we should not include an audience in the token request.
		 * See: https://github.com/camunda/camunda-8-js-sdk/issues/60
		 */
		if (
			audienceType === 'MODELER' &&
			!this.isCamundaSaaS && // Self-Managed
			!this.camundaModelerOAuthAudience // User didn't set an audience
		) {
			return '' // No audience in token request
		}
		if (audienceType === 'MODELER' && this.isCamundaSaaS) {
			return 'audience=api.cloud.camunda.io&'
		}
		return `audience=${this.getAudience(audienceType)}&`
	}

	private makeDebouncedTokenRequest({
		audienceType,
		clientIdToUse,
		clientSecretToUse,
	}: {
		audienceType: TokenGrantAudienceType
		clientIdToUse: string
		clientSecretToUse: Secret
	}) {
		const body = `${this.addAudienceIfNeeded(
			audienceType
		)}client_id=${encodeURIComponent(
			clientIdToUse
		)}&client_secret=${encodeURIComponent(
			clientSecretToUse.reveal()
		)}&grant_type=client_credentials`
		/* Add a scope to the token request, if one is set */
		const bodyWithScope = this.scope ? `${body}&scope=${this.scope}` : body

		const options = {
			body: bodyWithScope,
			headers: {
				'content-type': 'application/x-www-form-urlencoded',
				'user-agent': this.userAgentString,
				accept: '*/*',
			},
			https: {
				key: revealSecret(this.#mTLSPrivateKey),
				cert: this.mTLSCertChain,
			},
		}

		trace(`Making token request to the token endpoint: `)
		trace(`  ${this.authServerUrl}`)
		trace({
			url: this.authServerUrl,
			body: this.redactClientSecret(bodyWithScope),
			hasClientCertificate: !!this.mTLSCertChain,
			hasPrivateKey: !!this.#mTLSPrivateKey,
		})
		// Boundary: `options` holds the plain secret, and HTTP client errors keep a
		// reference to it. Every failure leaves this method as a TokenRequestError
		// built from allowlisted fields, with no reference to the original.
		// See https://github.com/camunda/camunda-8-js-sdk/issues/917
		return this.rest
			.then((rest) => rest.post(this.authServerUrl, options))
			.then((res) => {
				// If status 401 from SaaS, throw to trigger memoization upstream
				if (this.isCamundaSaaS && res.statusCode === 401) {
					throw new TokenRequestError('401 Unauthorized', { statusCode: 401 })
				}
				return JSON.parse(res.body)
			})
			.then((t) => {
				trace(`Got token from OAuth endpoint`)
				const isTokenError = (t: unknown): t is TokenError =>
					!!(t as TokenError).error
				if (isTokenError(t)) {
					throw TokenRequestError.fromOAuthError('Failed to get token', t, [
						clientSecretToUse.reveal(),
					])
				}
				if (t.access_token === undefined) {
					this.log.error(
						`Failed to get token: no access_token in response for audience ${audienceType}`
					)
					throw new TokenRequestError(
						'Failed to get token: no access_token in response'
					)
				}
				// Validate the JWT here with a fixed diagnostic: a jwt-decode parser
				// error can quote fragments of the payload, which may echo credentials.
				let payload: unknown
				try {
					payload = jwtDecode(t.access_token)
				} catch {
					throw new TokenRequestError(
						'Failed to get token: access_token is not a valid JWT'
					)
				}
				const exp =
					payload && typeof payload === 'object'
						? (payload as { exp?: unknown }).exp
						: null
				if (
					payload === null ||
					typeof payload !== 'object' ||
					(exp !== undefined &&
						(typeof exp !== 'number' || !Number.isFinite(exp)))
				) {
					throw new TokenRequestError(
						'Failed to get token: access_token has an invalid exp claim'
					)
				}
				// Declared metadata fields must be scalars of the expected type and
				// must not echo the client secret in any form (raw, URL- or
				// form-encoded); they are logged and cached.
				const secretValue = clientSecretToUse.reveal()
				// The access_token is cached, written to disk and sent on every
				// request; jwtDecode does not check the signature segment, so an
				// echoed secret there would otherwise pass.
				// The JWT payload is base64url-encoded, so a raw search of
				// access_token cannot see a (digits-only) secret echoed as exp; the
				// decoded exp is logged and cached, so check it too.
				if (
					containsSecret(t.access_token, [secretValue]) ||
					(exp !== undefined && containsSecret(String(exp), [secretValue]))
				) {
					throw new TokenRequestError(
						'Failed to get token: invalid access_token in token response'
					)
				}
				const badField = (
					[
						['scope', 'string'],
						['token_type', 'string'],
					] as const
				).find(([k, type]) => {
					const v = (t as Record<string, unknown>)[k]
					if (v === undefined) return false
					if (typeof v !== type) return true
					return containsSecret(v as string, [secretValue])
				})
				if (badField) {
					throw new TokenRequestError(
						`Failed to get token: invalid ${badField[0]} in token response`
					)
				}
				// expires_in may be a number or a string of digits (e.g. Entra ID v1
				// returns "3599"); normalise to a number, reject anything else.
				const rawExpiresIn: unknown = (t as Record<string, unknown>).expires_in
				let expiresIn: number | undefined
				if (
					(typeof rawExpiresIn === 'number' ||
						typeof rawExpiresIn === 'string') &&
					containsSecret(String(rawExpiresIn), [secretValue])
				) {
					// e.g. a digits-only secret echoed as expires_in.
					throw new TokenRequestError(
						'Failed to get token: invalid expires_in in token response'
					)
				} else if (rawExpiresIn === undefined) {
					expiresIn = undefined
				} else if (
					typeof rawExpiresIn === 'number' &&
					Number.isFinite(rawExpiresIn)
				) {
					expiresIn = rawExpiresIn
				} else if (
					typeof rawExpiresIn === 'string' &&
					/^\d+$/.test(rawExpiresIn)
				) {
					expiresIn = Number(rawExpiresIn)
				} else {
					throw new TokenRequestError(
						'Failed to get token: invalid expires_in in token response'
					)
				}
				// Copy only the declared Token fields: arbitrary response properties
				// (e.g. an echoed request body) must not reach the caches.
				const token = {
					access_token: t.access_token,
					scope: t.scope,
					expires_in: expiresIn,
					token_type: t.token_type,
					audience: audienceType,
				} as Token
				if (this.useFileCache) {
					this.sendToFileCache({
						audience: audienceType,
						token,
						clientId: clientIdToUse,
					})
				}
				this.sendToMemoryCache({
					audience: audienceType,
					token,
					clientId: clientIdToUse,
				})
				return this.addBearer(token.access_token)
			})
			.catch((e) => {
				const clean = TokenRequestError.from(
					e,
					`Error requesting token for Client Id ${clientIdToUse}`,
					[clientSecretToUse.reveal()]
				)
				this.log.error(`Error requesting OAuth token: ${clean.message}`)
				throw clean
			})
	}

	private sendToMemoryCache({
		audience,
		token,
		clientId,
	}: {
		audience: TokenGrantAudienceType
		token: Token
		clientId: string
	}) {
		const key = this.getCacheKey(clientId, audience)
		try {
			const decoded = jwtDecode(token.access_token)
			// Keeping this in the code base to help with debugging
			// trace(`Caching token in memory: ${JSON.stringify(decoded, null, 2)}`)
			trace(`Caching token for ${audience} in memory. Expiry: ${decoded.exp}`)
			// A missing or non-numeric `exp` is treated as already expired, so it
			// can never make isExpired() compare against NaN.
			const exp: unknown = decoded.exp
			this.tokenCache[key] = {
				...token,
				expiry: typeof exp === 'number' && Number.isFinite(exp) ? exp : 0,
			}
		} catch (e) {
			const err = e as Error
			this.log.error(`Failed to cache token in memory for audience ${audience}`)
			this.log.error(errorForLogging(err))
			throw e
		}
	}

	private retrieveFromFileCache(
		clientId: string,
		audience: TokenGrantAudienceType
	) {
		let token: Token
		const tokenFileName = this.getCachedTokenFileName(clientId, audience)
		if (!fs.existsSync(tokenFileName) && !isSymlink(tokenFileName)) {
			trace(`No file cached token for ${audience} found`)
			return null
		}
		// Fingerprint of the contents we read, so the read path can skip a
		// file it already rejected until its contents change.
		let readFingerprint: string | undefined
		try {
			trace(`Reading file cached token for ${audience}`)
			// Refuses symlinks and files owned by another user, and ignores an
			// own file left with group/other access, e.g. by an older SDK
			// (#737, #925).
			const read = readSecureFile(tokenFileName)
			if (!read.ok) {
				this.log.warn(
					`Ignoring OAuth token cache file ${tokenFileName} because ${read.reason}.`
				)
				return null
			}
			readFingerprint = createHash('sha256').update(read.data).digest('hex')
			if (
				this.rejectedCacheFiles.has(tokenFileName) &&
				this.rejectedCacheFiles.get(tokenFileName) === readFingerprint
			) {
				// Already rejected; still waiting for a write to replace it.
				return null
			}
			const normalised = OAuthProvider.normaliseCachedToken(
				JSON.parse(read.data)
			)
			if (!normalised) {
				// Written by an incompatible (older or newer) SDK version, or
				// corrupt. Reject it (the file is kept) and skip it until a fresh
				// token write replaces it.
				this.discardCacheFile(
					tokenFileName,
					`Unrecognised token cache file format for audience ${audience}`,
					readFingerprint
				)
				return null
			}
			token = normalised
			trace(`Retrieved token from file cache`)
			if (this.isExpired(token)) {
				trace(`File cached token is expired`)
				return null
			}
			this.sendToMemoryCache({ audience, token, clientId })
			return token
		} catch (e) {
			const err = e as Error
			trace(
				`Failed to read token from file cache for audience ${audience}: ${err.message}`
			)
			this.discardCacheFile(
				tokenFileName,
				`Failed to read token from file cache for audience ${audience}`,
				readFingerprint
			)
			return null
		}
	}

	private sendToFileCache({
		audience,
		token,
		clientId,
	}: {
		audience: TokenGrantAudienceType
		token: Token
		clientId: string
	}) {
		if (!this.useFileCache) {
			return
		}
		const file = this.getCachedTokenFileName(clientId, audience)
		let decoded: { exp?: number }
		try {
			decoded = jwtDecode(token.access_token)
		} catch (e) {
			const err = e as Error
			this.log.warn(
				`Failed to decode OAuth token before writing to file cache for audience ${audience}`
			)
			this.log.warn(errorForLogging(err))
			return
		}

		try {
			// Exclusive 0600 temp file renamed into place: never writes through a
			// symlink or into a file another user prepared (#737, #925).
			writeSecureFile(
				this.cacheDir,
				path.basename(file),
				JSON.stringify({
					...token,
					expiry: decoded.exp ?? 0,
				})
			)
			this.rejectedCacheFiles.delete(file)
			trace(`Wrote OAuth token to file ${file}`)
		} catch (e) {
			// writeSecureFile already removed its temp file. Switch the disk
			// cache off rather than failing (and logging) on every token.
			this.disableFileCache(`Error writing OAuth token to file ${file}`, e)
		}
	}

	private isExpired(token: Token) {
		const currentTime = Date.now()

		// token.expiry is seconds since Unix Epoch
		// The Date constructor expects milliseconds since Unix Epoch
		const tokenExpiryMs = token.expiry * 1000

		trace(`Checking token expiry for ${token.audience}`)
		trace(`  Current time: ${currentTime}`)
		trace(`  Token expiry: ${tokenExpiryMs}`)

		// If the token has 10 seconds (by default) or less left, renew it.
		// The Identity server token cache is cleared 30 seconds before the token expires, allowing us to renew it
		// See: https://github.com/camunda/camunda-8-js-sdk/issues/125
		const tokenIsExpired = currentTime >= tokenExpiryMs - this.refreshWindow
		return tokenIsExpired
	}

	private evictFromMemoryCache(
		audience: TokenGrantAudienceType,
		clientId: string
	) {
		const key = this.getCacheKey(clientId, audience)
		delete this.tokenCache[key]
	}

	private evictFromFileCache({
		audienceType,
		clientId,
	}: {
		audienceType: TokenGrantAudienceType
		clientId: string
	}) {
		const filename = this.getCachedTokenFileName(clientId, audienceType)
		if (this.useFileCache && fs.existsSync(filename)) {
			try {
				fs.unlinkSync(filename)
			} catch (e) {
				this.disableFileCache(`Cannot remove expired token file ${filename}`, e)
			}
		}
	}

	/**
	 * Accepts token cache files from this and earlier SDK versions. Returns
	 * null for anything unusable, so the caller discards it.
	 * Earlier versions may have written no `expiry`, or a string one; in that
	 * case it is ignored and derived from the JWT.
	 */
	private static normaliseCachedToken(parsed: unknown): Token | null {
		if (!parsed || typeof parsed !== 'object') return null
		const t = parsed as Omit<Partial<Token>, 'expiry'> & { expiry?: unknown }
		if (typeof t.access_token !== 'string' || t.access_token.length === 0) {
			return null
		}
		// A JWT's own `exp` is authoritative: it must be a finite number, or the
		// entry is discarded. The file's `expiry` is only used for opaque
		// (non-JWT) tokens, and only when it is a finite number. A string or
		// missing expiry is never trusted, so it can't keep a token alive.
		// A payload that decodes to a non-object (false, 0, "", null) is not a
		// valid JWT: reject it rather than falling back to the file's expiry.
		let decoded: unknown
		let isJwt = true
		try {
			decoded = jwtDecode(t.access_token)
		} catch {
			isJwt = false
		}
		if (isJwt && (decoded === null || typeof decoded !== 'object')) {
			return null
		}
		const expiry: unknown = isJwt
			? (decoded as { exp?: unknown }).exp
			: t.expiry
		if (typeof expiry !== 'number' || !Number.isFinite(expiry)) return null
		return { ...(t as Token), expiry }
	}

	/**
	 * Rejects an unusable cache file. It is not deleted: between any check and
	 * an unlink, another process could rename a fresh token into place, and the
	 * unlink would remove it. Instead a fingerprint of its contents is
	 * remembered, so this instance skips that file (without re-warning) until
	 * its contents change.
	 */
	private discardCacheFile(file: string, reason: string, fingerprint?: string) {
		if (
			this.rejectedCacheFiles.has(file) &&
			this.rejectedCacheFiles.get(file) === fingerprint
		) {
			return
		}
		this.log.warn(
			`${reason}. Ignoring cache file ${file} until it is replaced.`
		)
		this.rejectedCacheFiles.set(file, fingerprint)
	}

	/**
	 * Falls back to the in-memory cache for the rest of this instance's life.
	 * Logs once.
	 */
	private disableFileCache(reason: string, e?: unknown) {
		if (!this.useFileCache) return
		this.useFileCache = false
		this.log.warn(
			`${reason}. Disabling the OAuth token disk cache for this client; tokens are cached in memory only.`
		)
		if (e) this.log.warn(errorForLogging(e as Error))
	}

	/**
	 * Makes a value safe for use in a cache file name. See `fileNamePart`.
	 */
	public static safeFileNameComponent(value: string): string {
		return fileNamePart(value)
	}

	private getCacheKey = (clientId: string, audience: TokenGrantAudienceType) =>
		`${clientId}-${audience}`
	private getCachedTokenFileName = (
		clientId: string,
		audience: TokenGrantAudienceType
	) =>
		path.join(
			this.cacheDir,
			`oauth-token-${fileNamePart(clientId)}-${audience}.json`
		)

	private getAudience(audience: TokenGrantAudienceType) {
		return this.audienceMap[audience]
	}

	private addBearer(token: string) {
		return { authorization: `Bearer ${token}` }
	}

	private redactClientSecret(body: string) {
		return body.replace(/(client_secret=)[^&]*/g, '$1[REDACTED]')
	}

	// Mutable for test overrides; legacy cooldown window (no longer used for tarpit persistence, retained for backward compatibility of tests)
	public static SAAS_401_COOLDOWN_MS = 30000

	/**
	 * Known Camunda SaaS OAuth hosts. Used for centralised SaaS detection.
	 */
	private static readonly SAAS_OAUTH_HOSTS = [
		'login.cloud.camunda.io',
		'login.cloud.dev.ultrawombat.com',
	]

	/**
	 * Determines whether the given OAuth URL belongs to a Camunda SaaS environment.
	 * Normalises the URL by stripping trailing slashes, query params, and fragments
	 * so that logically equivalent URLs are detected consistently.
	 */
	private static isSaaSUrl(oauthUrl: string | undefined): boolean {
		try {
			const parsed = new URL(oauthUrl ?? '')
			const normalizedPath = parsed.pathname.replace(/\/+$/, '')
			return (
				OAuthProvider.SAAS_OAUTH_HOSTS.includes(parsed.host) &&
				normalizedPath === '/oauth/token'
			)
		} catch {
			return false
		}
	}

	private getCredentialAudienceKey({
		clientId,
		audienceType,
	}: {
		clientId: string
		audienceType: TokenGrantAudienceType
	}) {
		return `${clientId}::${audienceType}`
	}

	private is401Error(e: unknown): e is Error {
		if (!e || typeof e !== 'object') {
			return false
		}
		const obj = e as {
			statusCode?: number
			response?: { statusCode?: number }
			message?: string
		}
		const statusCode = obj.statusCode ?? obj.response?.statusCode
		const msg = obj.message ?? ''
		return (
			statusCode === 401 || /\b401\b/.test(msg) || /Unauthorized/i.test(msg)
		)
	}

	/** Persistent 401 tarpit helpers */
	private getTarpitFilePath({
		clientId,
		clientSecret,
		audienceType,
	}: {
		clientId: string
		clientSecret: Secret
		audienceType: TokenGrantAudienceType
	}) {
		const hash = this.hashSecret(clientSecret)
		return path.join(
			this.cacheDir,
			`oauth-401-tarpit-${fileNamePart(clientId)}-${audienceType}-${hash}.json`
		)
	}

	private isTarpitted(file: string) {
		return this.tarpit401.has(file) && fs.existsSync(file)
	}

	private hashSecret(secret: Secret) {
		// Deterministic, computationally expensive derivation using PBKDF2.
		// We use a constant salt for filename determinism while increasing cost via iterations.
		// Output truncated to 16 hex chars (same length as previous SHA-256 truncation) to keep filename compact.
		// NOTE: This is not for security storage of the secret (never store raw secret); just obfuscation + cost hardening.
		const SALT = 'camunda-oauth-tarpit-filename-salt-v1'
		try {
			const derived = pbkdf2Sync(secret.reveal(), SALT, 100_000, 32, 'sha256')
			return derived.toString('hex').slice(0, 16)
		} catch (err) {
			// Fail if PBKDF2 is unavailable; do not fall back to insecure hash.
			throw new Error(
				'PBKDF2 algorithm is unavailable for hashing secret: ' +
					(err instanceof Error ? err.message : String(err))
			)
		}
	}

	private createTarpitFile({
		clientId,
		clientSecret,
		audienceType,
		reason,
	}: {
		clientId: string
		clientSecret: Secret
		audienceType: TokenGrantAudienceType
		reason: string
	}) {
		if (!this.useFileCache) return
		const file = this.getTarpitFilePath({
			clientId,
			clientSecret,
			audienceType,
		})
		if (fs.existsSync(file)) {
			this.tarpit401.add(file)
			return
		}
		const payload = {
			createdAt: new Date().toISOString(),
			clientId,
			audienceType,
			reason,
			message: 'Persistent 401 tarpit – clear manually to retry',
		}
		try {
			writeSecureFile(
				this.cacheDir,
				path.basename(file),
				JSON.stringify(payload, null, 2)
			)
			this.tarpit401.add(file)
			trace(`Created persistent 401 tarpit file ${file}`)
		} catch (e) {
			trace(`Failed to write tarpit file ${file}: ${(e as Error).message}`)
		}
	}

	/** Public static helper to clear a specific persistent 401 tarpit */
	public static clear401Tarpit({
		cacheDir = OAuthProvider.defaultTokenCache,
		clientId,
		clientSecret,
		audienceType,
	}: {
		cacheDir?: string
		clientId: string
		clientSecret: string | Secret
		audienceType: TokenGrantAudienceType
	}) {
		try {
			// Reuse instance hashing logic deterministically (without needing an instance): replicate PBKDF2 parameters.
			const SALT = 'camunda-oauth-tarpit-filename-salt-v1'
			const hash = pbkdf2Sync(
				revealSecret(clientSecret) ?? '',
				SALT,
				100_000,
				32,
				'sha256'
			)
				.toString('hex')
				.slice(0, 16)

			const file = path.join(
				cacheDir,
				`oauth-401-tarpit-${fileNamePart(
					clientId
				)}-${audienceType}-${hash}.json`
			)
			if (fs.existsSync(file)) {
				fs.unlinkSync(file)
			}
			// Best-effort in-memory cleanup for existing instances
			for (const inst of Array.from(OAuthProvider.instances)) {
				try {
					inst.tarpit401.delete(file)
					const credentialKey = inst.getCredentialAudienceKey({
						clientId,
						audienceType,
					})
					delete inst.memoized401[credentialKey]
				} catch (_) {
					/* ignore */
				}
			}
		} catch (_) {
			/* ignore */
		}
	}
}
