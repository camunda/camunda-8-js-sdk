import chalk from 'chalk'
import { Duration } from 'typed-duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CamundaRestClient } from '../../c8/lib/CamundaRestClient'
import type { components } from '../../dto/schema'
import type { ZeebeGrpcClient } from '../../zeebe'
import type * as ZB from '../../zeebe/lib/interfaces-1.0'
import type { StatefulLogInterceptor } from '../../zeebe/lib/StatefulLogInterceptor'
import { ZBStreamWorker } from '../../zeebe/lib/ZBStreamWorker'
import { ZBWorker } from '../../zeebe/zb/ZBWorker'

/**
 * Regression test for https://github.com/camunda/camunda-8-js-sdk/issues/935
 *
 * The hand-written job surfaces (job.fail / job.error / job.complete) copied
 * request fields one by one and dropped some (gRPC `job.fail` lost `variables`;
 * REST `completeJob` lost `result`).
 *
 * The field lists below are typed as `Required<Record<keyof SpecSchema, ...>>`
 * of the bundled REST spec schemas (src/dto/schema.ts). When the spec gains a
 * property, these objects no longer typecheck (`npm test` runs
 * `typecheck:tests` first) until the test — and so the surface — supports it.
 * `jobLeaseToken` is runtime-owned and excluded; the bundled spec does not
 * define it yet.
 */

type Schemas = components['schemas']
type AllFields<T> = Required<{
	[K in Exclude<keyof T, 'jobLeaseToken'>]: unknown
}>

const failFields: AllFields<Schemas['JobFailRequest']> = {
	errorMessage: 'boom',
	retries: 7,
	retryBackOff: 1234,
	variables: { failVar: 1 },
}

const errorFields: AllFields<Schemas['JobErrorRequest']> = {
	errorCode: 'BPMN_ERR',
	errorMessage: 'bpmn error',
	variables: { errorVar: 2 },
}

const completeFields: AllFields<Schemas['JobCompletionRequest']> = {
	variables: { completeVar: 3 },
	result: {
		type: 'userTask',
		denied: true,
		deniedReason: 'no',
		corrections: { assignee: 'someone' },
	},
}

const grpcJob = {
	key: '123',
	retries: 5,
	processInstanceKey: '1',
	variables: {},
	customHeaders: {},
}

// Polling workers start a referenced pollInterval timer in their constructor;
// track them so teardown can close() them and clear it.
const openWorkers: Array<ZBWorker<never, never, never>> = []

afterEach(async () => {
	await Promise.all(openWorkers.splice(0).map((w) => w.close()))
})

const makeGrpcWorker = (zbClient: Record<string, unknown>) => {
	const worker = new ZBWorker<never, never, never>({
		grpcClient: {
			on: vi.fn(),
			topologySync: vi.fn(async () => undefined),
			activateJobsStream: vi.fn(),
			close: vi.fn(async () => undefined),
			removeAllListeners: vi.fn(),
		} as unknown as ZB.ZBGrpc,
		id: 'unit-test-worker',
		taskType: 'unit-test-task',
		options: {
			pollInterval: Duration.hours.of(1),
			longPoll: Duration.seconds.of(30),
			timeout: Duration.seconds.of(60),
		},
		idColor: chalk.white,
		zbClient: zbClient as unknown as ZeebeGrpcClient,
		log: {
			logDebug: vi.fn(),
			logInfo: vi.fn(),
			logError: vi.fn(),
		} as unknown as StatefulLogInterceptor,
		taskHandler: vi.fn() as ZB.ZBWorkerTaskHandler<never, never, never>,
		tenantIds: undefined,
	})
	openWorkers.push(worker)
	return worker
}

const makeStreamWorker = (zbClient: Record<string, unknown>) =>
	new ZBStreamWorker({
		grpcClient: {} as never,
		log: {
			logInfo: vi.fn(),
			logDebug: vi.fn(),
			logError: vi.fn(),
		} as never,
		zbClient: zbClient as never,
	})

type Handlers = ZB.JobCompletionInterface<ZB.IOutputVariables>

const grpcTransports: Array<
	[string, (zbClient: Record<string, unknown>) => Handlers]
> = [
	[
		'ZBWorker (polling)',
		(zbClient) => {
			const worker = makeGrpcWorker(zbClient)
			const handlers = (
				worker as unknown as {
					makeCompleteHandlers: (job: unknown) => Handlers
				}
			).makeCompleteHandlers(grpcJob)
			return handlers
		},
	],
	[
		'ZBStreamWorker (streaming)',
		(zbClient) =>
			(
				makeStreamWorker(zbClient) as unknown as {
					makeCompleteHandlers: (job: unknown, taskType: string) => Handlers
				}
			).makeCompleteHandlers(grpcJob, 'unit-test-task'),
	],
]

const mockZbClient = () => ({
	failJob: vi.fn().mockResolvedValue(undefined),
	throwError: vi.fn().mockResolvedValue(undefined),
	completeJob: vi.fn().mockResolvedValue(undefined),
	cancelProcessInstance: vi.fn().mockResolvedValue(undefined),
})

describe.each(grpcTransports)('gRPC %s job surfaces', (_name, make) => {
	it('job.fail(config) forwards every JobFailRequest field', async () => {
		const zbClient = mockZbClient()
		await make(zbClient).fail({ ...failFields } as ZB.JobFailureConfiguration)
		expect(zbClient.failJob).toHaveBeenCalledWith(
			expect.objectContaining({ ...failFields, jobKey: '123' })
		)
	})

	it('job.fail(config) without retries decrements the retry count', async () => {
		const zbClient = mockZbClient()
		await make(zbClient).fail({ errorMessage: 'x' })
		expect(zbClient.failJob).toHaveBeenCalledWith(
			expect.objectContaining({ retries: grpcJob.retries - 1 })
		)
	})

	it('job.error(config) forwards every JobErrorRequest field', async () => {
		const zbClient = mockZbClient()
		await make(zbClient).error({ ...errorFields } as ZB.ErrorJobWithVariables)
		expect(zbClient.throwError).toHaveBeenCalledWith(
			expect.objectContaining({ ...errorFields, jobKey: '123' })
		)
	})

	it('job.complete forwards variables (the only gRPC CompleteJobRequest field)', async () => {
		const zbClient = mockZbClient()
		await make(zbClient).complete(
			completeFields.variables as ZB.IOutputVariables
		)
		expect(zbClient.completeJob).toHaveBeenCalledWith({
			jobKey: '123',
			variables: completeFields.variables,
		})
	})
})

describe('REST job surfaces', () => {
	const setup = () => {
		const client = new CamundaRestClient({
			config: {
				CAMUNDA_AUTH_STRATEGY: 'NONE',
				ZEEBE_REST_ADDRESS: 'http://localhost:8080',
			},
		})
		const post = vi.fn().mockResolvedValue({ body: '{}' })
		Object.assign(client, {
			rest: Promise.resolve({ post }),
			getHeaders: async () => ({}),
		})
		const job = (
			client as unknown as {
				addJobMethods: (
					job: unknown
				) => ReturnType<CamundaRestClient['activateJobs']> extends PromiseLike<
					Array<infer J>
				>
					? J
					: never
			}
		).addJobMethods({ jobKey: '42', retries: 5, processInstanceKey: '1' })
		const sentBody = (path: string) => {
			const call = post.mock.calls.find((c) => c[0] === path)
			expect(call).toBeDefined()
			return JSON.parse(call![1].body)
		}
		return { client, post, job, sentBody }
	}

	it('job.fail forwards every JobFailRequest field', async () => {
		const { job, sentBody } = setup()
		await job.fail({ ...failFields } as ZB.JobFailureConfiguration)
		expect(sentBody('jobs/42/failure')).toEqual(failFields)
	})

	it('job.error forwards every JobErrorRequest field', async () => {
		const { job, sentBody } = setup()
		await job.error({ ...errorFields } as ZB.ErrorJobWithVariables)
		expect(sentBody('jobs/42/error')).toEqual(errorFields)
	})

	it('job.complete forwards every JobCompletionRequest field', async () => {
		const { job, sentBody } = setup()
		const { variables, ...options } = completeFields
		await job.complete(
			variables as ZB.IProcessVariables,
			options as ZB.JobCompletionOptions
		)
		expect(sentBody('jobs/42/completion')).toEqual(completeFields)
	})

	it('completeJob (direct call) forwards every JobCompletionRequest field', async () => {
		const { client, post } = setup()
		await client.completeJob({
			jobKey: '42',
			...(completeFields as {
				variables: ZB.IProcessVariables
				result: ZB.JobResult
			}),
		})
		expect(JSON.parse(post.mock.calls[0][1].body)).toEqual(completeFields)
	})
})
