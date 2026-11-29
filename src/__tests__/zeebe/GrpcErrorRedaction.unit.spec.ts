/**
 * Errors on the gRPC paths can carry credentials in their message, for example
 * when a custom headers provider or a proxy puts them there. Every place that
 * logs, emits or debug-prints such a message must redact it first.
 *
 * See https://github.com/camunda/camunda-8-js-sdk/issues/914
 */
import { EventEmitter } from 'events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import chalk from 'chalk'
import d from 'debug'
import { Duration } from 'typed-duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CamundaEnvironmentConfigurator } from '../../lib/Configuration'
import {
	CamundaSupportLogger,
	sanitizeSensitiveString,
} from '../../lib/CamundaSupportLogger'
import type { IHeadersProvider } from '../../oauth'
import type { ZeebeGrpcClient } from '../../zeebe'
import { GrpcClient, MiddlewareSignals } from '../../zeebe/lib/GrpcClient'
import type * as ZB from '../../zeebe/lib/interfaces-1.0'
import { MockStdOut } from '../../zeebe/lib/MockStdOut'
import type { StatefulLogInterceptor } from '../../zeebe/lib/StatefulLogInterceptor'
import { ZBWorker } from '../../zeebe/zb/ZBWorker'

const SECRET = 'grpc-canary-9f3b7c'
const LEAKY_MESSAGE = `upstream said ZEEBE_CLIENT_SECRET=${SECRET} client_secret=${SECRET}`

const protoPath = path.join(__dirname, '..', '..', 'proto', 'zeebe.proto')

/** Captures everything written through the `debug` package. */
function captureDebug(namespace: string) {
	const lines: string[] = []
	d.enable(namespace)
	vi.spyOn(d, 'log').mockImplementation((...args: unknown[]) => {
		lines.push(args.map(String).join(' '))
	})
	return lines
}

const clients: GrpcClient[] = []

function grpcClient(getHeaders: () => Promise<Record<string, string>>) {
	const client = new GrpcClient({
		config: CamundaEnvironmentConfigurator.mergeConfigWithEnvironment({
			ZEEBE_GRPC_ADDRESS: 'localhost:26500',
		}),
		connectionTolerance: 1000,
		host: 'localhost:26500',
		loglevel: 'NONE',
		namespace: 'ZEEBE',
		oAuth: { getHeaders } as unknown as IHeadersProvider,
		stdout: new MockStdOut(),
		options: {},
		packageName: 'gateway_protocol',
		protoPath,
		service: 'Gateway',
		useTLS: false,
	})
	clients.push(client)
	const logged: string[] = []
	client.on(MiddlewareSignals.Log.Error, (m: unknown) => logged.push(String(m)))
	return { client, logged }
}

type Callable = Record<string, (req: unknown) => Promise<unknown>>
type Underlying = Record<string, (...args: unknown[]) => unknown>

afterEach(async () => {
	vi.restoreAllMocks()
	d.disable()
	await Promise.all(clients.map((c) => c.close().catch(() => undefined)))
	clients.length = 0
})

describe('sanitizeSensitiveString', () => {
	it('redacts environment-variable style keys with a prefix', () => {
		for (const key of [
			'ZEEBE_CLIENT_SECRET',
			'CAMUNDA_CONSOLE_CLIENT_SECRET',
			'CAMUNDA_BASIC_AUTH_PASSWORD',
			'MY_API_KEY',
			'SERVICE_TOKEN',
		]) {
			const out = sanitizeSensitiveString(`${key}=${SECRET} next`)
			expect(out, key).not.toContain(SECRET)
			expect(out, key).toContain(`${key}=[REDACTED]`)
		}
	})

	it('does not redact words that only end in a credential name', () => {
		expect(sanitizeSensitiveString('notoken=visible')).toBe('notoken=visible')
	})
})

describe('GrpcClient error paths redact credentials', () => {
	it('stream call: a headers provider failure is redacted when emitted and debug-logged', async () => {
		const debugLines = captureDebug('camunda:grpc')
		const { client, logged } = grpcClient(() =>
			Promise.reject(new Error(LEAKY_MESSAGE))
		)

		const result = (await (client as unknown as Callable).activateJobsStream(
			{}
		)) as { error?: unknown }

		expect(result.error).toBeInstanceOf(Error)
		expect(logged.length).toBeGreaterThan(0)
		expect(logged.join('\n')).not.toContain(SECRET)
		expect(debugLines.join('\n')).toContain('activateJobsStream error')
		expect(debugLines.join('\n')).not.toContain(SECRET)
	})

	it('stream call: an error emitted by the stream is redacted when emitted', async () => {
		const { client, logged } = grpcClient(async () => ({}))
		const stream = Object.assign(new EventEmitter(), {
			destroy: vi.fn(),
			cancel: vi.fn(),
		})
		;(client.client as unknown as Underlying).activateJobs = () => stream

		await (client as unknown as Callable).activateJobsStream({})
		stream.emit(
			'error',
			Object.assign(new Error(`13 INTERNAL: ${LEAKY_MESSAGE}`), {
				code: 13,
				details: LEAKY_MESSAGE,
			})
		)

		expect(logged.length).toBeGreaterThan(0)
		expect(logged.join('\n')).not.toContain(SECRET)
	})

	it('unary call: the callback error is redacted in debug output and still rejects unchanged', async () => {
		const debugLines = captureDebug('camunda:grpc')
		const { client } = grpcClient(async () => ({}))
		const original = Object.assign(
			new Error(`16 UNAUTHENTICATED: ${LEAKY_MESSAGE}`),
			{
				code: 16,
			}
		)
		;(client.client as unknown as Underlying).topology = (
			_req: unknown,
			_md: unknown,
			cb: unknown
		) => (cb as (e: unknown) => void)(original)

		await expect((client as unknown as Callable).topologySync({})).rejects.toBe(
			original
		)
		expect(debugLines.join('\n')).toContain('topologySync error')
		expect(debugLines.join('\n')).not.toContain(SECRET)
	})
})

describe('ZBWorkerBase error paths redact credentials', () => {
	function worker(
		activateJobsStream: ReturnType<typeof vi.fn>,
		logDebug = vi.fn()
	) {
		const grpc = Object.assign(new EventEmitter(), {
			activateJobsStream,
			topologySync: vi.fn(async () => undefined),
			close: vi.fn(async () => undefined),
		})
		return new ZBWorker<never, never, never>({
			grpcClient: grpc as unknown as ZB.ZBGrpc,
			id: 'redaction-worker',
			taskType: 'redaction-task',
			options: {
				pollInterval: Duration.hours.of(1),
				longPoll: Duration.seconds.of(30),
				timeout: Duration.seconds.of(60),
				CAMUNDA_JOB_WORKER_MAX_BACKOFF_MS: 10_000,
			},
			idColor: chalk.white,
			zbClient: {
				failJob: vi.fn(),
				cancelProcessInstance: vi.fn(),
			} as unknown as ZeebeGrpcClient,
			log: {
				logDebug,
				logInfo: vi.fn(),
				logError: vi.fn(),
			} as unknown as StatefulLogInterceptor,
			taskHandler: vi.fn() as ZB.ZBWorkerTaskHandler<never, never, never>,
			tenantIds: undefined,
		})
	}

	it('a stream error returned by the gRPC client is redacted in debug output', async () => {
		const debugLines = captureDebug('camunda:worker')
		const w = worker(
			vi.fn().mockResolvedValueOnce({ error: new Error(LEAKY_MESSAGE) })
		)

		await (w as unknown as { poll: () => Promise<void> }).poll()

		expect(debugLines.join('\n')).toContain('Stream error')
		expect(debugLines.join('\n')).not.toContain(SECRET)
		await w.close()
	})
})

describe('ZBWorkerBase job completion', () => {
	it('a failed job completion is redacted in the debug log and still rejects unchanged', async () => {
		const original = new Error(LEAKY_MESSAGE)
		const logDebug = vi.fn()
		const grpc = Object.assign(new EventEmitter(), {
			activateJobsStream: vi.fn(),
			topologySync: vi.fn(async () => undefined),
			close: vi.fn(async () => undefined),
		})
		const w = new ZBWorker<never, never, never>({
			grpcClient: grpc as unknown as ZB.ZBGrpc,
			id: 'redaction-worker',
			taskType: 'redaction-task',
			options: {
				pollInterval: Duration.hours.of(1),
				longPoll: Duration.seconds.of(30),
				timeout: Duration.seconds.of(60),
				CAMUNDA_JOB_WORKER_MAX_BACKOFF_MS: 10_000,
			},
			idColor: chalk.white,
			zbClient: {
				failJob: vi.fn(),
				completeJob: vi.fn(() => Promise.reject(original)),
				cancelProcessInstance: vi.fn(),
			} as unknown as ZeebeGrpcClient,
			log: {
				logDebug,
				logInfo: vi.fn(),
				logError: vi.fn(),
			} as unknown as StatefulLogInterceptor,
			taskHandler: vi.fn() as ZB.ZBWorkerTaskHandler<never, never, never>,
			tenantIds: undefined,
		})

		await expect(
			(
				w as unknown as {
					completeJob: (key: string, vars?: object) => Promise<unknown>
				}
			).completeJob('42', {})
		).rejects.toBe(original)

		const logged = logDebug.mock.calls.map((c) => String(c[0])).join('\n')
		expect(logged).toContain('Completing job 42 for redaction-task threw')
		expect(logged).not.toContain(SECRET)
		await w.close()
	})
})

describe('GrpcClient support log', () => {
	it('does not write auth headers from the headers provider to the support log', async () => {
		const logFile = path.join(
			fs.mkdtempSync(path.join(os.tmpdir(), 'support-log-')),
			'camunda-support.log'
		)
		const logger = CamundaSupportLogger.getInstance() as unknown as {
			enabled: boolean
			filepath: string
		}
		const saved = { enabled: logger.enabled, filepath: logger.filepath }
		logger.enabled = true
		logger.filepath = logFile
		try {
			const { client } = grpcClient(async () => ({
				authorization: `Bearer ${SECRET}-bearer`,
				'x-custom-auth': `${SECRET}-custom`,
			}))
			;(client.client as unknown as Underlying).topology = (
				_req: unknown,
				_md: unknown,
				cb: unknown
			) => (cb as (e: unknown, r: unknown) => void)(null, {})

			await (client as unknown as Callable).topologySync({})

			const written = fs.readFileSync(logFile, 'utf8')
			expect(written).toContain(
				'metadata keys: user-agent, authorization, x-custom-auth'
			)
			expect(written).not.toContain(SECRET)
		} finally {
			logger.enabled = saved.enabled
			logger.filepath = saved.filepath
		}
	})

	it('redacts the message and details of a stream error in the support log', async () => {
		const logFile = path.join(
			fs.mkdtempSync(path.join(os.tmpdir(), 'support-log-')),
			'camunda-support.log'
		)
		const logger = CamundaSupportLogger.getInstance() as unknown as {
			enabled: boolean
			filepath: string
		}
		const saved = { enabled: logger.enabled, filepath: logger.filepath }
		logger.enabled = true
		logger.filepath = logFile
		try {
			const { client } = grpcClient(async () => ({}))
			const stream = Object.assign(new EventEmitter(), {
				destroy: vi.fn(),
				cancel: vi.fn(),
			})
			;(client.client as unknown as Underlying).activateJobs = () => stream
			await (client as unknown as Callable).activateJobsStream({})
			stream.emit(
				'error',
				Object.assign(new Error(`13 INTERNAL: ${LEAKY_MESSAGE}`), {
					code: 13,
					details: LEAKY_MESSAGE,
				})
			)
			const written = fs.readFileSync(logFile, 'utf8')
			expect(written).toContain('activateJobsStream error emitted by stream')
			expect(written).not.toContain(SECRET)
		} finally {
			logger.enabled = saved.enabled
			logger.filepath = saved.filepath
		}
	})
})
