import { randomUUID } from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import util from 'util'

import debug from 'debug'
import { afterEach, describe, expect, it } from 'vitest'

import { CamundaRestClient } from '../../c8/lib/CamundaRestClient'
import { OperateApiClient } from '../../operate'
import { ZeebeGrpcClient } from '../../zeebe'

/**
 * Credentials passed to client constructors must not reach debug traces, and
 * mTLS private key material must not be reachable by inspecting a gRPC client.
 */
const canary = () => `CANARY-${randomUUID()}`

describe('client construction does not leak credentials', () => {
	const origLog = debug.log
	afterEach(() => {
		debug.log = origLog
		debug.disable()
	})

	it.each([
		['OperateApiClient', (config: object) => new OperateApiClient({ config })],
		[
			'CamundaRestClient',
			(config: object) => new CamundaRestClient({ config }),
		],
	])('%s debug traces do not print a raw password', (_name, make) => {
		const secret = canary()
		const out: string[] = []
		debug.enable('*')
		debug.log = (...args: unknown[]) =>
			out.push(args.map((a) => util.inspect(a, { depth: 10 })).join(' '))
		make({
			CAMUNDA_AUTH_STRATEGY: 'BASIC',
			CAMUNDA_BASIC_AUTH_USERNAME: 'user',
			CAMUNDA_BASIC_AUTH_PASSWORD: secret,
		})
		debug.disable()
		expect(out.join('\n')).not.toContain(secret)
	})

	it('ZeebeGrpcClient does not expose mTLS private key on inspection', async () => {
		const secret = canary()
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbkey-'))
		const keyPath = path.join(dir, 'key.pem')
		fs.writeFileSync(keyPath, secret)
		const zbc = new ZeebeGrpcClient({
			config: {
				CAMUNDA_AUTH_STRATEGY: 'NONE',
				ZEEBE_GRPC_ADDRESS: 'grpc://localhost:1',
				CAMUNDA_CUSTOM_PRIVATE_KEY_PATH: keyPath,
				zeebeGrpcSettings: { ZEEBE_GRPC_CLIENT_RETRY: false },
			},
		})
		try {
			await (zbc as unknown as { grpc: Promise<unknown> }).grpc.catch(
				() => undefined
			)
			const rendered = util.inspect(zbc, { depth: 6, showHidden: true })
			expect(rendered).not.toContain(secret)
			expect(JSON.stringify(Object.keys(zbc))).not.toContain('customSSL')
			expect(
				(zbc as unknown as { options: Record<string, unknown> }).options
					.customSSL
			).toBeUndefined()
		} finally {
			await zbc.close()
			fs.rmSync(dir, { recursive: true, force: true })
		}
	})
})
