import type { AppConfig } from '@mem9/config';
import type { DeepAnalysisReportMessage } from '@mem9/contracts';
import { AppError, gzipJson } from '@mem9/shared';
import { Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

import { DeepAnalysisReportProcessorService } from './deep-analysis-report-processor.service';

const TEST_QWEN_MODEL = 'test-qwen-model';
const TEST_LEASE_TOKEN = 'test-execution-token';
const TEST_FINGERPRINT = Buffer.from('01'.repeat(32), 'hex');

function createExecutionMocks() {
  return {
    claimDeepAnalysisExecution: jest.fn<Promise<string | null>, [string, Buffer, 'source' | 'worker']>().mockResolvedValue(TEST_LEASE_TOKEN),
    renewDeepAnalysisExecution: jest.fn<Promise<boolean>, [string, Buffer, string]>().mockResolvedValue(true),
    updateDeepAnalysisExecution: jest.fn<Promise<void>, [string, Buffer, string, Prisma.DeepAnalysisReportUncheckedUpdateInput]>().mockResolvedValue(undefined),
  };
}

describe('deep report queue isolation', () => {
  const message: DeepAnalysisReportMessage = {
    messageType: 'deep_report', reportId: 'dar_owned', apiKeyFingerprintHex: '01'.repeat(32), traceId: 'trace',
  };
  function setup() {
    const repository = {
      getOwnedDeepAnalysisReport: jest.fn().mockResolvedValue({ id: message.reportId, status: 'COMPLETED', internalComment: null }),
      ...createExecutionMocks(),
    };
    const storage = { getObjectBuffer: jest.fn(), putJson: jest.fn() };
    const qwen = { getConfiguredModel: jest.fn().mockReturnValue(TEST_QWEN_MODEL), analyzeChunk: jest.fn(), synthesize: jest.fn() };
    const processor = new DeepAnalysisReportProcessorService(repository as never, storage as never, qwen as never, createConfig());
    const expectNoSideEffects = () => {
      expect(repository.updateDeepAnalysisExecution).not.toHaveBeenCalled();
      for (const operation of Object.values(storage)) expect(operation).not.toHaveBeenCalled();
      for (const operation of Object.values(qwen)) expect(operation).not.toHaveBeenCalled();
    };
    return { repository, storage, qwen, processor, expectNoSideEffects };
  }

  it('keeps provider exception text out of the public report failure field', async () => {
    const fixture = setup();
    fixture.repository.getOwnedDeepAnalysisReport.mockResolvedValue({
      id: message.reportId, status: 'QUEUED', internalComment: null,
    });
    fixture.storage.getObjectBuffer.mockRejectedValue(new Error('provider-key-secret tenant data'));
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      await fixture.processor.process(message);
      expect(fixture.repository.updateDeepAnalysisExecution).toHaveBeenLastCalledWith(
        message.reportId, TEST_FINGERPRINT, TEST_LEASE_TOKEN,
        expect.objectContaining({ status: 'FAILED', errorCode: 'DEEP_ANALYSIS_PROCESSING_FAILED',
          errorMessage: 'Analysis processing failed. Please retry.' }),
      );
    } finally {
      log.mockRestore();
    }
  });

  it.each([undefined, '', '01', 'gg'.repeat(32), '01'.repeat(32) + 'junk', '01'.repeat(32) + '\n'])('rejects an absent or malformed owner %p before lookup', async (owner) => {
    const fixture = setup();
    await expect(fixture.processor.process({ ...message, apiKeyFingerprintHex: owner } as DeepAnalysisReportMessage)).rejects.toThrow();
    expect(fixture.repository.getOwnedDeepAnalysisReport).not.toHaveBeenCalled();
    fixture.expectNoSideEffects();
  });

  it.each([null, {}, { ...message, reportId: undefined }, { ...message, reportId: '' }, { ...message, reportId: 42 }, { ...message, messageType: 'analysis_llm' }])(
    'rejects malformed routing %p before lookup', async (body) => {
      const fixture = setup();
      await expect(fixture.processor.process(body as DeepAnalysisReportMessage)).rejects.toMatchObject({ code: 'INVALID_REPORT_MESSAGE' });
      expect(fixture.repository.getOwnedDeepAnalysisReport).not.toHaveBeenCalled();
      fixture.expectNoSideEffects();
    },
  );

  it.each(['not owned', 'database unavailable'])('leaves report state and source storage untouched when the owner lookup fails: %s', async (reason) => {
    const fixture = setup();
    fixture.repository.getOwnedDeepAnalysisReport.mockRejectedValue(new Error(reason));
    await expect(fixture.processor.process({ ...message, apiKeyFingerprintHex: '02'.repeat(32) })).rejects.toThrow(reason);
    expect(fixture.repository.getOwnedDeepAnalysisReport).toHaveBeenCalledWith(message.reportId, Buffer.from('02'.repeat(32), 'hex'));
    fixture.expectNoSideEffects();
  });

  it.each(['COMPLETED', 'FAILED'])('checks ownership before skipping a terminal %s report', async (status) => {
    const fixture = setup();
    fixture.repository.getOwnedDeepAnalysisReport.mockResolvedValue({ id: message.reportId, status, internalComment: null });
    await expect(fixture.processor.process(message)).resolves.toBeUndefined();
    expect(fixture.repository.getOwnedDeepAnalysisReport).toHaveBeenCalledWith(message.reportId, Buffer.from(message.apiKeyFingerprintHex, 'hex'));
    expect(fixture.repository.updateDeepAnalysisExecution).not.toHaveBeenCalled();
    expect(fixture.storage.getObjectBuffer).not.toHaveBeenCalled();
    expect(fixture.repository.claimDeepAnalysisExecution).not.toHaveBeenCalled();
    fixture.expectNoSideEffects();
  });
});

describe('deep analysis worker execution leases', () => {
  const message: DeepAnalysisReportMessage = {
    messageType: 'deep_report', reportId: 'dar_lease', apiKeyFingerprintHex: '01'.repeat(32), traceId: 'trace_lease',
  };

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  function setup() {
    const report = {
      id: message.reportId,
      status: 'QUEUED',
      lang: 'en',
      sourceSnapshotObjectKey: 'deep-analysis/reports/dar_lease/source.json.gz',
      reportObjectKey: null as string | null,
      internalComment: null,
    };
    const repository = {
      getOwnedDeepAnalysisReport: jest.fn().mockImplementation(async () => ({ ...report })),
      ...createExecutionMocks(),
      // Any accidental return to unfenced writes is a test failure.
      updateDeepAnalysisReport: jest.fn().mockRejectedValue(new Error('Unfenced write')),
    };
    const storage = {
      getObjectBuffer: jest.fn().mockResolvedValue(gzipJson({
        fetchedAt: '2026-10-28T00:00:00Z',
        memoryCount: 1,
        memories: [{
          id: 'mem_1',
          content: 'Prefer detailed rollout planning for the dashboard project.',
          createdAt: '2026-10-27T00:00:00Z',
          updatedAt: '2026-10-27T00:00:00Z',
          tags: ['rollout'],
          metadata: null,
        }],
      })),
      putJson: jest.fn().mockResolvedValue(undefined),
      deleteObject: jest.fn().mockResolvedValue(undefined),
    };
    const qwen = {
      getConfiguredModel: jest.fn().mockReturnValue(TEST_QWEN_MODEL),
      createJson: jest.fn()
        .mockResolvedValueOnce(createChunkResult())
        .mockResolvedValueOnce(createSynthesisResult()),
    };
    const processor = new DeepAnalysisReportProcessorService(repository as never, storage as never, qwen as never, createConfig());
    return { report, repository, storage, qwen, processor };
  }

  it('does no source or model work when the queued report cannot be claimed', async () => {
    const fixture = setup();
    fixture.repository.claimDeepAnalysisExecution.mockResolvedValue(null);

    await fixture.processor.process(message);

    expect(fixture.repository.claimDeepAnalysisExecution).toHaveBeenCalledWith(message.reportId, TEST_FINGERPRINT, 'worker');
    expect(fixture.repository.updateDeepAnalysisExecution).not.toHaveBeenCalled();
    expect(fixture.repository.updateDeepAnalysisReport).not.toHaveBeenCalled();
    expect(fixture.storage.getObjectBuffer).not.toHaveBeenCalled();
    expect(fixture.storage.putJson).not.toHaveBeenCalled();
    expect(fixture.qwen.getConfiguredModel).not.toHaveBeenCalled();
    expect(fixture.qwen.createJson).not.toHaveBeenCalled();
  });

  it('performs a duplicate delivery only once when one worker wins the claim', async () => {
    const fixture = setup();
    fixture.repository.claimDeepAnalysisExecution.mockResolvedValueOnce(TEST_LEASE_TOKEN).mockResolvedValue(null);

    await Promise.all([fixture.processor.process(message), fixture.processor.process(message)]);

    expect(fixture.repository.claimDeepAnalysisExecution).toHaveBeenCalledTimes(2);
    expect(fixture.storage.getObjectBuffer).toHaveBeenCalledTimes(1);
    expect(fixture.qwen.createJson).toHaveBeenCalledTimes(2);
    expect(fixture.storage.putJson).toHaveBeenCalledTimes(1);
    expect(fixture.repository.updateDeepAnalysisReport).not.toHaveBeenCalled();
    for (const call of fixture.repository.updateDeepAnalysisExecution.mock.calls) {
      expect(call.slice(0, 3)).toEqual([message.reportId, TEST_FINGERPRINT, TEST_LEASE_TOKEN]);
    }
  });

  it('stops after an in-flight model call loses its lease without overwriting recovery', async () => {
    const fixture = setup();
    fixture.qwen.createJson.mockReset().mockImplementation(async () => {
      fixture.repository.renewDeepAnalysisExecution.mockResolvedValue(false);
      return createChunkResult();
    });

    await expect(fixture.processor.process(message)).resolves.toBeUndefined();

    expect(fixture.qwen.createJson).toHaveBeenCalledTimes(1);
    expect(fixture.storage.putJson).not.toHaveBeenCalled();
    expect(fixture.repository.updateDeepAnalysisExecution).toHaveBeenCalledTimes(2);
    expect(fixture.repository.updateDeepAnalysisReport).not.toHaveBeenCalled();
    expect(fixture.repository.updateDeepAnalysisExecution.mock.calls.map((call) => call[3].status)).toEqual(['PREPARING', 'ANALYZING']);
  });

  it('deletes only its unpublished attempt after lease loss during the S3 upload', async () => {
    const fixture = setup();
    fixture.storage.putJson.mockImplementation(async () => {
      fixture.report.reportObjectKey = 'deep-analysis/reports/dar_lease/attempts/another-owner/report.json';
      fixture.repository.renewDeepAnalysisExecution.mockResolvedValue(false);
    });

    await expect(fixture.processor.process(message)).resolves.toBeUndefined();

    expect(fixture.storage.deleteObject).toHaveBeenCalledTimes(1);
    expect(fixture.storage.deleteObject).toHaveBeenCalledWith(`deep-analysis/reports/dar_lease/attempts/${TEST_LEASE_TOKEN}/report.json`);
    expect(fixture.repository.updateDeepAnalysisExecution.mock.calls.some((call) => call[3].status === 'COMPLETED' || call[3].status === 'FAILED')).toBe(false);
    expect(fixture.repository.updateDeepAnalysisReport).not.toHaveBeenCalled();
  });

  it('preserves an attempt that was published before an ambiguous database error', async () => {
    const fixture = setup();
    fixture.repository.updateDeepAnalysisExecution.mockImplementation(async (_id, _fingerprint, _token, data) => {
      if (data.status === 'COMPLETED') {
        fixture.report.status = 'COMPLETED';
        if (typeof data.reportObjectKey === 'string') {
          fixture.report.reportObjectKey = data.reportObjectKey;
        }
        fixture.repository.renewDeepAnalysisExecution.mockResolvedValue(false);
        throw new Error('Database response interrupted after commit');
      }
    });

    await expect(fixture.processor.process(message)).resolves.toBeUndefined();

    expect(fixture.storage.deleteObject).not.toHaveBeenCalled();
    expect(fixture.report.reportObjectKey).toBe(`deep-analysis/reports/dar_lease/attempts/${TEST_LEASE_TOKEN}/report.json`);
    expect(fixture.repository.updateDeepAnalysisExecution.mock.calls.some((call) => call[3].status === 'FAILED')).toBe(false);
  });

  it('keeps the attempt for later reconciliation when the publication reread fails', async () => {
    const fixture = setup();
    fixture.storage.putJson.mockImplementation(async () => {
      fixture.repository.renewDeepAnalysisExecution.mockResolvedValue(false);
      fixture.repository.getOwnedDeepAnalysisReport.mockRejectedValue(new Error('Database unavailable'));
    });

    await expect(fixture.processor.process(message)).resolves.toBeUndefined();

    expect(fixture.storage.putJson).toHaveBeenCalledTimes(1);
    expect(fixture.storage.deleteObject).not.toHaveBeenCalled();
    expect(fixture.repository.updateDeepAnalysisReport).not.toHaveBeenCalled();
  });

  it.each(['initial update', 'source read'])('records operational failures in %s through the lease fence', async (operation) => {
    const fixture = setup();
    const failure = new AppError('Snapshot unavailable', { statusCode: 503, code: 'SOURCE_UNAVAILABLE' });
    if (operation === 'initial update') {
      fixture.repository.updateDeepAnalysisExecution.mockRejectedValueOnce(failure);
    } else {
      fixture.storage.getObjectBuffer.mockRejectedValue(failure);
    }

    await fixture.processor.process(message);

    expect(fixture.repository.updateDeepAnalysisExecution).toHaveBeenLastCalledWith(message.reportId, TEST_FINGERPRINT, TEST_LEASE_TOKEN, expect.objectContaining({ status: 'FAILED', errorCode: 'SOURCE_UNAVAILABLE' }));
    expect(fixture.repository.updateDeepAnalysisReport).not.toHaveBeenCalled();
    expect(fixture.qwen.createJson).not.toHaveBeenCalled();
  });
});

function createConfig(overrides?: Partial<AppConfig['analysis']>): AppConfig {
  return {
    app: {
      env: 'test',
      port: 3000,
      workerHealthPort: 3001,
      logLevel: 'info',
      pepper: 'test-pepper-1234567890',
    },
    sentry: {
      dsn: undefined,
    },
    database: {
      url: 'mysql://localhost/mem9',
    },
    redis: {
      url: 'redis://localhost:6379',
    },
    aws: {
      region: 'us-east-1',
      forcePathStyle: false,
      s3BucketAnalysisPayloads: 'bucket',
      sqsAnalysisBatchQueueUrl: 'analysis-batch',
      sqsAnalysisBatchDlqUrl: 'analysis-batch-dlq',
      sqsAnalysisLlmQueueUrl: 'analysis-llm',
      sqsAnalysisLlmDlqUrl: 'analysis-llm-dlq',
    },
    analysis: {
      jobResultTtlSeconds: 86400,
      payloadRetentionDays: 7,
      defaultBatchSize: 100,
      maxBatchMemories: 100,
      maxBatchBytes: 1024 * 1024,
      maxMemoriesPerRequest: 100,
      pipelineVersion: 'v1',
      taxonomyVersion: 'v3',
      mem9SourceApiBaseUrl: 'http://127.0.0.1:8080/v1alpha2/mem9s',
      mem9SourcePageSize: 200,
      mem9SourceRequestTimeoutMs: 10000,
      mem9SourceFetchRetries: 2,
      mem9SourceFetchRetryBaseMs: 250,
      mem9SourceDeleteConcurrency: 4,
      deepAnalysisDailyLimitBypassFingerprints: [],
      qwenApiBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      qwenApiKey: 'test-qwen-key',
      qwenModel: TEST_QWEN_MODEL,
      qwenRequestTimeoutMs: 120000,
      deepAnalysisChunkConcurrency: 5,
      ...overrides,
    },
    goVerify: {
      mode: 'remote',
      baseUrl: 'http://127.0.0.1:8080',
      timeoutMs: 3000,
      sharedSecret: 'local-secret',
    },
    sqs: {
      waitTimeSeconds: 10,
      visibilityTimeoutSeconds: 30,
      visibilityHeartbeatSeconds: 10,
    },
  };
}

function createChunkResult(overrides?: {
  index?: number;
  success?: boolean;
  httpStatus?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  requestedAt?: string;
  finishedAt?: string;
  promptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  parsed?: Record<string, unknown> | null;
}) {
  const promptTokens = Object.prototype.hasOwnProperty.call(
    overrides ?? {},
    'promptTokens',
  )
    ? (overrides?.promptTokens ?? null)
    : 10;
  const completionTokens = Object.prototype.hasOwnProperty.call(
    overrides ?? {},
    'completionTokens',
  )
    ? (overrides?.completionTokens ?? null)
    : 2;
  const totalTokens = Object.prototype.hasOwnProperty.call(
    overrides ?? {},
    'totalTokens',
  )
    ? (overrides?.totalTokens ?? null)
    : 12;
  const parsed = Object.prototype.hasOwnProperty.call(overrides ?? {}, 'parsed')
    ? (overrides?.parsed ?? null)
    : {
        summary: `chunk ${overrides?.index ?? 1}`,
        themes: [
          {
            name: `theme-${overrides?.index ?? 1}`,
            memoryIds: [`mem_${overrides?.index ?? 1}`],
          },
        ],
        entities: {
          people: [`Person ${overrides?.index ?? 1}`],
          teams: [],
          projects: [],
          tools: [],
          places: [],
        },
        personaSignals: {
          workingStyle: [`Working style ${overrides?.index ?? 1}`],
          goals: [],
          preferences: [],
          constraints: [],
          decisionSignals: [],
          notableRoutines: [],
          contradictionsOrTensions: [],
        },
        relationships: [],
      };

  return {
    parsed,
    usage: {
      model: TEST_QWEN_MODEL,
      promptTokens,
      completionTokens,
      totalTokens,
      usageMissing:
        promptTokens === null ||
        completionTokens === null ||
        totalTokens === null,
    },
    requestMeta: {
      stage: 'chunk_analysis' as const,
      success: overrides?.success ?? true,
      requested: true,
      httpStatus: overrides?.httpStatus ?? 200,
      parseSucceeded: (overrides?.success ?? true) && parsed !== null,
      errorCode: overrides?.errorCode ?? null,
      errorMessage: overrides?.errorMessage ?? null,
      requestedAt: overrides?.requestedAt ?? '2026-03-28T00:00:00.000Z',
      finishedAt: overrides?.finishedAt ?? '2026-03-28T00:00:01.000Z',
    },
  };
}

function createSynthesisResult() {
  return {
    parsed: null,
    usage: {
      model: TEST_QWEN_MODEL,
      promptTokens: 90,
      completionTokens: 20,
      totalTokens: 110,
      usageMissing: false,
    },
    requestMeta: {
      stage: 'global_synthesis' as const,
      success: false,
      requested: true,
      httpStatus: 200,
      parseSucceeded: false,
      errorCode: 'QWEN_JSON_PARSE_FAILED',
      errorMessage: 'Unexpected token',
      requestedAt: '2026-03-28T00:00:02.000Z',
      finishedAt: '2026-03-28T00:00:03.000Z',
    },
    rawResponse: {
      source: 'message_content' as const,
      preview: '{"summary": invalid json',
      truncated: false,
    },
  };
}

describe('deep analysis report processor service', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps deterministic duplicates when the model labels different long-content memories as duplicates', async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const prefix = 'Review dashboards and preserve detailed rollout decisions. '.repeat(240);
    expect(prefix.length).toBeGreaterThan(12000);
    const memories = [
      { id: 'mem_1', content: `${prefix}The final decision is to deploy.` },
      { id: 'mem_2', content: `${prefix}The final decision is to wait.` },
      { id: 'mem_3', content: `${prefix}The final decision is to deploy.` },
      { id: 'mem_4', content: 'Prefer structured summaries.' },
    ].map((memory, index) => ({
      ...memory,
      createdAt: `2026-03-${20 + index}T00:00:00Z`,
      updatedAt: `2026-03-${20 + index}T00:00:00Z`,
      memoryType: 'insight',
      tags: ['rollout'],
      metadata: null,
    }));
    const repository = {
      getOwnedDeepAnalysisReport: jest.fn().mockResolvedValue({
        id: 'dar_long',
        status: 'QUEUED',
        lang: 'en',
        sourceSnapshotObjectKey: 'deep-analysis/reports/dar_long/source.json.gz',
        internalComment: null,
      }),
      ...createExecutionMocks(),
    };
    const storage = {
      getObjectBuffer: jest.fn().mockResolvedValue(gzipJson({
        fetchedAt: '2026-03-28T00:00:00Z',
        memoryCount: memories.length,
        memories,
      })),
      putJson: jest.fn(),
    };
    const qwen = {
      getConfiguredModel: jest.fn(() => TEST_QWEN_MODEL),
      createJson: jest.fn()
        .mockResolvedValueOnce(createChunkResult())
        .mockResolvedValueOnce({
          ...createSynthesisResult(),
          parsed: {
            quality: {
              duplicateClusters: [{ canonicalMemoryId: 'mem_1', duplicateMemoryIds: ['mem_2'] }],
            },
          },
          requestMeta: {
            ...createSynthesisResult().requestMeta,
            success: true,
            parseSucceeded: true,
            errorCode: null,
            errorMessage: null,
          },
        }),
    };
    const processor = new DeepAnalysisReportProcessorService(
      repository as never,
      storage as never,
      qwen as never,
      createConfig(),
    );

    await processor.process({
      messageType: 'deep_report',
      apiKeyFingerprintHex: '01'.repeat(32),
      reportId: 'dar_long',
      traceId: 'trace_long',
    });

    expect(storage.putJson).toHaveBeenCalledTimes(1);
    const [reportObjectKey, report] = storage.putJson.mock.calls[0] as [string, unknown];
    expect(reportObjectKey).toBe(`deep-analysis/reports/dar_long/attempts/${TEST_LEASE_TOKEN}/report.json`);
    expect(report).toMatchObject({
      overview: {
        memoryCount: 4,
        deduplicatedMemoryCount: 3,
      },
      quality: {
        duplicateMemoryCount: 1,
        duplicateClusters: [{
          canonicalMemoryId: 'mem_1',
          duplicateMemoryIds: ['mem_3'],
        }],
      },
    });
    expect(repository.updateDeepAnalysisExecution).toHaveBeenLastCalledWith(
      'dar_long',
      TEST_FINGERPRINT,
      TEST_LEASE_TOKEN,
      expect.objectContaining({ status: 'COMPLETED', progressPercent: 100 }),
    );
    expect(repository.updateDeepAnalysisExecution).not.toHaveBeenCalledWith(
      'dar_long',
      TEST_FINGERPRINT,
      TEST_LEASE_TOKEN,
      expect.objectContaining({ status: 'FAILED' }),
    );
  });

  it('builds a completed report with cleaned themes, entities, duplicate counts, and usage audit', async () => {
    const logSpy = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    const repository = {
      getOwnedDeepAnalysisReport: jest.fn(async () => ({
        id: 'dar_1',
        status: 'QUEUED',
        lang: 'zh-CN',
        sourceSnapshotObjectKey: 'deep-analysis/reports/dar_1/source.json.gz',
        internalComment: null,
      })),
      ...createExecutionMocks(),
    };
    const storage = {
      getObjectBuffer: jest.fn(async () =>
        gzipJson({
          fetchedAt: '2026-03-28T00:00:00Z',
          memoryCount: 4,
          memories: [
            {
              id: 'mem_1',
              content:
                'Prefer structured memory capture and work with Alice Johnson on the dashboard roadmap.',
              createdAt: '2026-03-20T00:00:00Z',
              updatedAt: '2026-03-20T00:00:00Z',
              memoryType: 'insight',
              tags: ['dashboard-roadmap'],
              metadata: null,
            },
            {
              id: 'mem_2',
              content:
                'Prefer structured memory capture and work with Alice Johnson on the dashboard roadmap.',
              createdAt: '2026-03-21T00:00:00Z',
              updatedAt: '2026-03-21T00:00:00Z',
              memoryType: 'insight',
              tags: ['dashboard-roadmap'],
              metadata: null,
            },
            {
              id: 'mem_3',
              content:
                'Every morning Bosn reviews traffic dashboards and prioritizes concise but detailed summaries for the Platform Team.',
              createdAt: '2026-03-22T00:00:00Z',
              updatedAt: '2026-03-22T00:00:00Z',
              memoryType: 'insight',
              tags: ['traffic-ops'],
              metadata: null,
            },
            {
              id: 'mem_4',
              content:
                'Need to automate duplicate cleanup for memory analysis while keeping canonical entries stable.',
              createdAt: '2026-03-23T00:00:00Z',
              updatedAt: '2026-03-23T00:00:00Z',
              memoryType: 'insight',
              tags: ['memory-analysis'],
              metadata: null,
            },
          ],
        }),
      ),
      putJson: jest.fn(async () => undefined),
    };
    const qwen = {
      getConfiguredModel: jest.fn(() => TEST_QWEN_MODEL),
      createJson: jest
        .fn()
        .mockImplementationOnce(async () => ({
          ...createChunkResult({
            promptTokens: 120,
            completionTokens: 30,
            totalTokens: 150,
            parsed: {
              summary:
                'Alice and Bosn repeatedly align on dashboard roadmap execution.',
              themes: [
                { name: 'dashboard roadmap', memoryIds: ['mem_1', 'mem_3'] },
              ],
              entities: {
                people: ['Alice Johnson', 'Bosn'],
                teams: ['Platform Team'],
                projects: ['dashboard roadmap'],
                tools: ['React'],
                places: [],
              },
              personaSignals: {
                workingStyle: [
                  'Prefers structured reviews and staged rollout decisions.',
                ],
                goals: ['Keep memory insight workflows durable.'],
                preferences: ['Concise but information-dense summaries.'],
                constraints: ['Do not delete canonical memories.'],
                decisionSignals: [
                  'Balances speed and correctness in dashboard work.',
                ],
                notableRoutines: ['Reviews traffic dashboards every morning.'],
                contradictionsOrTensions: [
                  'Wants concise output without losing implementation detail.',
                ],
              },
              relationships: [],
            },
          }),
        }))
        .mockImplementationOnce(async () => createSynthesisResult()),
    };
    const processor = new DeepAnalysisReportProcessorService(
      repository as never,
      storage as never,
      qwen as never,
      createConfig() as never,
    );

    await processor.process({
      messageType: 'deep_report',
      apiKeyFingerprintHex: '01'.repeat(32),
      reportId: 'dar_1',
      traceId: 'trace_1',
    });

    const systemPrompts = qwen.createJson.mock.calls.map((call) => String(call[1]));
    expect(systemPrompts[0]).toContain('资深用户研究员和长期记忆');
    expect(systemPrompts[0]).toContain('current_priority（最多5项）');
    expect(systemPrompts[0]).toContain('companion_style（150字以内）');
    expect(systemPrompts[1]).toContain('constraint（最多5项）');

    expect(storage.putJson).toHaveBeenCalledTimes(1);
    const [, report] = storage.putJson.mock.calls[0] as unknown as [
      string,
      {
        overview: {
          memoryCount: number;
          deduplicatedMemoryCount: number;
        };
        persona: {
          summary: string;
          workingStyle: string[];
          notableRoutines: string[];
          contradictionsOrTensions: string[];
          evidenceHighlights: Array<{ memoryIds: string[] }>;
        };
        themeLandscape: {
          highlights: Array<{ name: string }>;
        };
        entities: {
          people: Array<{ label: string }>;
          teams: Array<{ label: string }>;
        };
        discoveries: Array<{ title: string; kind: string }>;
        quality: {
          duplicateRatio: number;
          duplicateMemoryCount: number;
          duplicateClusters: Array<{
            canonicalMemoryId: string;
            duplicateMemoryIds: string[];
          }>;
        };
      },
    ];

    expect(report).toMatchObject({
      overview: {
        memoryCount: 4,
        deduplicatedMemoryCount: 3,
      },
      quality: {
        duplicateMemoryCount: 1,
        duplicateClusters: [
          {
            canonicalMemoryId: 'mem_1',
            duplicateMemoryIds: ['mem_2'],
          },
        ],
      },
    });
    expect(report.quality.duplicateRatio).toBe(0.25);
    expect(report.persona.summary.length).toBeGreaterThan(80);
    expect(report.persona.workingStyle.length).toBeGreaterThan(0);
    expect(report.persona.notableRoutines.length).toBeGreaterThan(0);
    expect(report.persona.evidenceHighlights[0]?.memoryIds?.[0]).toBeTruthy();
    expect(report.discoveries.length).toBeGreaterThan(0);
    expect(report.discoveries.map((item) => item.kind)).toEqual(
      expect.arrayContaining(['focus_area', 'hygiene']),
    );
    expect(
      report.themeLandscape.highlights.map((item) => item.name),
    ).not.toEqual(expect.arrayContaining(['the', 'for', 'user', 'team']));
    expect(report.entities.people.map((item) => item.label)).toEqual(
      expect.arrayContaining(['Alice Johnson', 'Bosn']),
    );
    expect(report.entities.teams.map((item) => item.label)).not.toEqual(
      expect.arrayContaining(['team', 'Platform']),
    );
    expect(logSpy.mock.calls.map((call) => String(call[0]))).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          '"event":"deep_analysis_chunk_analysis_started"',
        ),
        expect.stringContaining('"event":"deep_analysis_chunk_started"'),
        expect.stringContaining('"event":"deep_analysis_chunk_completed"'),
        expect.stringContaining(
          '"event":"deep_analysis_global_synthesis_started"',
        ),
        expect.stringContaining(
          '"event":"deep_analysis_global_synthesis_completed"',
        ),
        expect.stringContaining('"event":"deep_analysis_report_completed"'),
      ]),
    );

    const internalCommentUpdates = (
      repository.updateDeepAnalysisExecution.mock.calls as unknown as Array<
        [string, Buffer, string, { internalComment?: string }]
      >
    )
      .map((call) => call[3]?.internalComment)
      .filter((value): value is string => typeof value === 'string')
      .map(
        (value) =>
          JSON.parse(value) as {
            aggregate: {
              requestCount: number;
              successCount: number;
              failureCount: number;
              promptTokens: number;
              completionTokens: number;
              totalTokens: number;
            };
            calls: Array<{
              stage: string;
              index: number;
              success: boolean;
            }>;
          },
      );
    const firstUsageUpdate = internalCommentUpdates.find(
      (payload) => payload.aggregate.requestCount === 1,
    );
    expect(firstUsageUpdate).toBeTruthy();
    const internalComment = firstUsageUpdate as {
      aggregate: {
        requestCount: number;
        successCount: number;
        failureCount: number;
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
      };
    };
    expect(internalComment.aggregate).toEqual({
      requestCount: 1,
      successCount: 1,
      failureCount: 0,
      promptTokens: 120,
      completionTokens: 30,
      totalTokens: 150,
    });

    expect(repository.updateDeepAnalysisExecution).toHaveBeenLastCalledWith(
      'dar_1',
      TEST_FINGERPRINT,
      TEST_LEASE_TOKEN,
      expect.objectContaining({
        status: 'COMPLETED',
        stage: 'COMPLETE',
        progressPercent: 100,
        reportObjectKey: `deep-analysis/reports/dar_1/attempts/${TEST_LEASE_TOKEN}/report.json`,
        internalComment: expect.any(String),
        previewJson: expect.objectContaining({
          summary: expect.any(String),
        }),
      }),
    );

    const finalCall = (
      repository.updateDeepAnalysisExecution.mock.calls as unknown as Array<
        [string, Buffer, string, { internalComment?: string }]
      >
    ).at(-1);
    const finalPayload = finalCall?.[3];
    expect(finalPayload?.internalComment).toBeTruthy();
    const finalInternalComment = JSON.parse(
      String(finalPayload?.internalComment),
    ) as {
      aggregate: {
        requestCount: number;
        successCount: number;
        failureCount: number;
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
      };
      calls: Array<{
        stage: string;
        index: number;
        success: boolean;
        httpStatus: number | null;
      }>;
    };
    expect(finalInternalComment.aggregate).toEqual({
      requestCount: 2,
      successCount: 1,
      failureCount: 1,
      promptTokens: 210,
      completionTokens: 50,
      totalTokens: 260,
    });
    expect(finalInternalComment.calls).toEqual([
      expect.objectContaining({
        stage: 'chunk_analysis',
        index: 1,
        success: true,
        httpStatus: 200,
      }),
      expect.objectContaining({
        stage: 'global_synthesis',
        index: 1,
        success: false,
        httpStatus: 200,
      }),
    ]);
  });

  it('normalizes new profile LLM fields into the existing persona report schema', async () => {
    const repository = {
      getOwnedDeepAnalysisReport: jest.fn(async () => ({
        id: 'dar_profile_alias',
        status: 'QUEUED',
        lang: 'zh-CN',
        sourceSnapshotObjectKey:
          'deep-analysis/reports/dar_profile_alias/source.json.gz',
        internalComment: null,
      })),
      ...createExecutionMocks(),
    };
    const storage = {
      getObjectBuffer: jest.fn(async () =>
        gzipJson({
          fetchedAt: '2026-03-28T00:00:00Z',
          memoryCount: 1,
          memories: [
            {
              id: 'mem_1',
              content:
                '用户长期关注 AI Agent 与 Memory，偏好直接结论、结构化方案和持续跟进。',
              createdAt: '2026-03-28T00:00:00Z',
              updatedAt: '2026-03-28T00:00:00Z',
              memoryType: 'insight',
              tags: ['profile'],
              metadata: null,
            },
          ],
        }),
      ),
      putJson: jest.fn(async () => undefined),
    };
    const qwen = {
      getConfiguredModel: jest.fn(() => TEST_QWEN_MODEL),
      createJson: jest
        .fn()
        .mockImplementationOnce(async () => createChunkResult({
          parsed: {
            summary: '用户长期关注 AI Agent 与 Memory。',
            themes: [],
            entities: {
              people: [],
              teams: [],
              projects: [],
              tools: ['AI Agent'],
              places: [],
            },
            personaSignals: {
              workingStyle: [],
              goals: [],
              preferences: [],
              constraints: [],
              decisionSignals: [],
              notableRoutines: [],
              contradictionsOrTensions: [],
            },
            relationships: [],
          },
        }))
        .mockImplementationOnce(async () => ({
          parsed: {
            overview: {
              memoryCount: 1,
              deduplicatedMemoryCount: 1,
              generatedAt: '2026-03-28T00:00:00.000Z',
              lang: 'zh-CN',
              timeSpan: { start: '2026-03-28T00:00:00.000Z', end: '2026-03-28T00:00:00.000Z' },
            },
            persona: {
              summary: '用户长期关注 AI Agent 与 Memory，偏好结构化、高效率协作。',
              current_priority: ['深入学习 AI Agent 与 Memory'],
              companion_style: '偏好直接给出结论，再提供结构化、可执行方案，并持续跟进长期目标。',
              constraint: ['回答需结构化，避免重复背景介绍'],
            },
            themeLandscape: { highlights: [] },
            entities: {
              people: [],
              teams: [],
              projects: [],
              tools: [],
              places: [],
            },
            relationships: [],
            discoveries: [],
            quality: {
              duplicateRatio: 0,
              duplicateMemoryCount: 0,
              noisyMemoryCount: 0,
              duplicateClusters: [],
              lowQualityExamples: [],
              coverageGaps: [],
            },
            recommendations: [],
            productSignals: {
              candidateNodes: [],
              candidateEdges: [],
              searchSeeds: [],
            },
          },
          usage: null,
          requestMeta: {
            stage: 'global_synthesis' as const,
            success: true,
            requested: true,
            httpStatus: 200,
            parseSucceeded: true,
            errorCode: null,
            errorMessage: null,
            requestedAt: '2026-03-28T00:00:01.000Z',
            finishedAt: '2026-03-28T00:00:02.000Z',
          },
          rawResponse: null,
        })),
    };
    const processor = new DeepAnalysisReportProcessorService(
      repository as never,
      storage as never,
      qwen as never,
      createConfig() as never,
    );

    await processor.process({
      messageType: 'deep_report',
      apiKeyFingerprintHex: '01'.repeat(32),
      reportId: 'dar_profile_alias',
      traceId: 'trace_profile_alias',
    });

    const [, report] = storage.putJson.mock.calls[0] as unknown as [
      string,
      {
        persona: {
          summary: string;
          goals: string[];
          workingStyle: string[];
          preferences: string[];
          constraints: string[];
        };
      },
    ];

    expect(report.persona.summary).toBe('用户长期关注 AI Agent 与 Memory，偏好结构化、高效率协作。');
    expect(report.persona.goals).toEqual(['深入学习 AI Agent 与 Memory']);
    expect(report.persona.workingStyle).toEqual(['偏好直接给出结论，再提供结构化、可执行方案，并持续跟进长期目标。']);
    expect(report.persona.preferences).toEqual(['偏好直接给出结论，再提供结构化、可执行方案，并持续跟进长期目标。']);
    expect(report.persona.constraints).toEqual(['回答需结构化，避免重复背景介绍']);
  });

  it('updates progress within chunk analysis for large reports', async () => {
    const memories = Array.from({ length: 181 }, (_, index) => ({
      id: `mem_${index + 1}`,
      content: `Every morning Bosn reviews React dashboard roadmap item ${index + 1} with Alice Johnson and prefers structured automation decisions for the Platform Team.`,
      createdAt: `2026-03-${String((index % 28) + 1).padStart(2, '0')}T00:00:00Z`,
      updatedAt: `2026-03-${String((index % 28) + 1).padStart(2, '0')}T00:00:00Z`,
      memoryType: 'insight',
      tags: [`dashboard-${index + 1}`],
      metadata: null,
    }));
    const repository = {
      getOwnedDeepAnalysisReport: jest.fn(async () => ({
        id: 'dar_progress',
        status: 'QUEUED',
        lang: 'en',
        sourceSnapshotObjectKey:
          'deep-analysis/reports/dar_progress/source.json.gz',
        internalComment: null,
      })),
      ...createExecutionMocks(),
    };
    const storage = {
      getObjectBuffer: jest.fn(async () =>
        gzipJson({
          fetchedAt: '2026-03-28T00:00:00Z',
          memoryCount: memories.length,
          memories,
        }),
      ),
      putJson: jest.fn(async () => undefined),
    };
    const qwen = {
      getConfiguredModel: jest.fn(() => TEST_QWEN_MODEL),
      createJson: jest
        .fn()
        .mockImplementationOnce(async () =>
          createChunkResult({
            success: false,
            httpStatus: 200,
            errorCode: 'QWEN_JSON_PARSE_FAILED',
            errorMessage: 'Unexpected token',
            parsed: null,
          }),
        )
        .mockImplementationOnce(async () =>
          createChunkResult({
            success: false,
            httpStatus: 200,
            errorCode: 'QWEN_JSON_PARSE_FAILED',
            errorMessage: 'Unexpected token',
            requestedAt: '2026-03-28T00:00:02.000Z',
            finishedAt: '2026-03-28T00:00:03.000Z',
            parsed: null,
          }),
        )
        .mockImplementationOnce(async () => createSynthesisResult()),
    };
    const processor = new DeepAnalysisReportProcessorService(
      repository as never,
      storage as never,
      qwen as never,
      createConfig() as never,
    );

    await processor.process({
      messageType: 'deep_report',
      apiKeyFingerprintHex: '01'.repeat(32),
      reportId: 'dar_progress',
      traceId: 'trace_progress',
    });

    const progressUpdates = (
      repository.updateDeepAnalysisExecution.mock.calls as unknown as Array<
        [string, Buffer, string, { progressPercent?: number }]
      >
    )
      .map((call) => call[3]?.progressPercent)
      .filter((value): value is number => typeof value === 'number');

    expect(progressUpdates).toEqual(
      expect.arrayContaining([10, 35, 47, 59, 60, 90, 100]),
    );
  });

  it('filters malformed chunk theme and relationship fields instead of crashing before synthesis', async () => {
    const repository = {
      getOwnedDeepAnalysisReport: jest.fn(async () => ({
        id: 'dar_malformed_chunk',
        status: 'QUEUED',
        lang: 'en',
        sourceSnapshotObjectKey:
          'deep-analysis/reports/dar_malformed_chunk/source.json.gz',
        internalComment: null,
      })),
      ...createExecutionMocks(),
    };
    const storage = {
      getObjectBuffer: jest.fn(async () =>
        gzipJson({
          fetchedAt: '2026-03-28T00:00:00Z',
          memoryCount: 4,
          memories: [
            {
              id: 'mem_1',
              content:
                'Prefer structured memory capture and work with Alice Johnson on the dashboard roadmap.',
              createdAt: '2026-03-20T00:00:00Z',
              updatedAt: '2026-03-20T00:00:00Z',
              memoryType: 'insight',
              tags: ['dashboard-roadmap'],
              metadata: null,
            },
            {
              id: 'mem_2',
              content:
                'Every morning Bosn reviews traffic dashboards and prioritizes concise but detailed summaries for the Platform Team.',
              createdAt: '2026-03-21T00:00:00Z',
              updatedAt: '2026-03-21T00:00:00Z',
              memoryType: 'insight',
              tags: ['traffic-ops'],
              metadata: null,
            },
            {
              id: 'mem_3',
              content:
                'Need to automate duplicate cleanup for memory analysis while keeping canonical entries stable.',
              createdAt: '2026-03-22T00:00:00Z',
              updatedAt: '2026-03-22T00:00:00Z',
              memoryType: 'insight',
              tags: ['memory-analysis'],
              metadata: null,
            },
            {
              id: 'mem_4',
              content:
                'Bosn plans to keep dashboard reporting workflows durable and document tradeoffs explicitly.',
              createdAt: '2026-03-23T00:00:00Z',
              updatedAt: '2026-03-23T00:00:00Z',
              memoryType: 'insight',
              tags: ['dashboard-roadmap'],
              metadata: null,
            },
          ],
        }),
      ),
      putJson: jest.fn(async () => undefined),
    };
    const qwen = {
      getConfiguredModel: jest.fn(() => TEST_QWEN_MODEL),
      createJson: jest
        .fn()
        .mockImplementationOnce(async () =>
          createChunkResult({
            parsed: {
              summary: 'dashboard collaboration and reporting routines',
              themes: [
                { name: 'dashboard roadmap', memoryIds: ['mem_1', 'mem_4'] },
                { memoryIds: ['mem_2'] },
              ],
              entities: {
                people: ['Alice Johnson', 'Bosn'],
                teams: ['Platform Team'],
                projects: ['dashboard roadmap'],
                tools: ['React'],
                places: [],
              },
              personaSignals: {
                workingStyle: [
                  'Prefers structured reviews and staged rollout decisions.',
                ],
                goals: ['Keep memory workflows durable.'],
                preferences: ['Concise but information-dense summaries.'],
                constraints: ['Do not delete canonical memories.'],
                decisionSignals: [
                  'Balances speed and correctness in dashboard work.',
                ],
                notableRoutines: ['Reviews dashboards every morning.'],
                contradictionsOrTensions: [
                  'Wants concise output without losing implementation detail.',
                ],
              },
              relationships: [
                {
                  source: 'user',
                  relation: 'works_with',
                  target: 'Alice Johnson',
                  confidence: 0.82,
                  evidenceMemoryIds: ['mem_1'],
                  evidenceExcerpts: [
                    'Prefer structured memory capture and work with Alice Johnson on the dashboard roadmap.',
                  ],
                },
                {
                  source: 'user',
                  relation: 'works_with',
                  confidence: 0.5,
                  evidenceMemoryIds: ['mem_2'],
                  evidenceExcerpts: ['invalid relationship without target'],
                },
              ],
            },
          }),
        )
        .mockImplementationOnce(async () => createSynthesisResult()),
    };
    const processor = new DeepAnalysisReportProcessorService(
      repository as never,
      storage as never,
      qwen as never,
      createConfig() as never,
    );

    await processor.process({
      messageType: 'deep_report',
      apiKeyFingerprintHex: '01'.repeat(32),
      reportId: 'dar_malformed_chunk',
      traceId: 'trace_malformed_chunk',
    });

    expect(qwen.createJson).toHaveBeenCalledTimes(2);
    expect(qwen.createJson).toHaveBeenNthCalledWith(
      2,
      'global_synthesis',
      expect.any(String),
      expect.any(String),
    );
    expect(repository.updateDeepAnalysisExecution).toHaveBeenLastCalledWith(
      'dar_malformed_chunk',
      TEST_FINGERPRINT,
      TEST_LEASE_TOKEN,
      expect.objectContaining({
        status: 'COMPLETED',
        stage: 'COMPLETE',
        progressPercent: 100,
        internalComment: expect.any(String),
      }),
    );

    const finalCall = (
      repository.updateDeepAnalysisExecution.mock.calls as unknown as Array<
        [string, Buffer, string, { internalComment?: string }]
      >
    ).at(-1);
    const finalInternalComment = JSON.parse(
      String(finalCall?.[3]?.internalComment),
    ) as {
      calls: Array<{
        stage: string;
        success: boolean;
      }>;
    };
    expect(finalInternalComment.calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: 'chunk_analysis',
          success: true,
        }),
        expect.objectContaining({
          stage: 'global_synthesis',
          success: false,
        }),
      ]),
    );
  });

  it('limits chunk analysis to five concurrent Qwen requests', async () => {
    const memories = Array.from({ length: 1081 }, (_, index) => ({
      id: `mem_${index + 1}`,
      content: `Memory ${index + 1} about Bosn, React, automation, and dashboard work with Alice Johnson.`,
      createdAt: `2026-03-${String((index % 28) + 1).padStart(2, '0')}T00:00:00Z`,
      updatedAt: `2026-03-${String((index % 28) + 1).padStart(2, '0')}T00:00:00Z`,
      memoryType: 'insight',
      tags: [`tag-${index + 1}`],
      metadata: null,
    }));
    const repository = {
      getOwnedDeepAnalysisReport: jest.fn(async () => ({
        id: 'dar_concurrency',
        status: 'QUEUED',
        lang: 'en',
        sourceSnapshotObjectKey:
          'deep-analysis/reports/dar_concurrency/source.json.gz',
        internalComment: null,
      })),
      ...createExecutionMocks(),
    };
    const storage = {
      getObjectBuffer: jest.fn(async () =>
        gzipJson({
          fetchedAt: '2026-03-28T00:00:00Z',
          memoryCount: memories.length,
          memories,
        }),
      ),
      putJson: jest.fn(async () => undefined),
    };
    let notifyFirstWave: () => void = () => undefined;
    const firstWaveStarted = new Promise<void>(resolve => { notifyFirstWave = resolve; });
    let inFlight = 0;
    let maxInFlight = 0;
    const pendingChunkResolves: Array<() => void> = [];
    const qwen = {
      getConfiguredModel: jest.fn(() => TEST_QWEN_MODEL),
      createJson: jest.fn(async (stage: string) => {
        if (stage === 'global_synthesis') {
          return createSynthesisResult();
        }

        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (inFlight === 5) notifyFirstWave();
        await new Promise<void>((resolve) => {
          pendingChunkResolves.push(() => {
            inFlight -= 1;
            resolve();
          });
        });

        return createChunkResult();
      }),
    };
    const processor = new DeepAnalysisReportProcessorService(
      repository as never,
      storage as never,
      qwen as never,
      createConfig({
        deepAnalysisChunkConcurrency: 5,
      }) as never,
    );

    const processPromise = processor.process({
      messageType: 'deep_report',
      apiKeyFingerprintHex: '01'.repeat(32),
      reportId: 'dar_concurrency',
      traceId: 'trace_concurrency',
    });

    await firstWaveStarted;
    expect(maxInFlight).toBe(5);
    expect(pendingChunkResolves).toHaveLength(5);

    pendingChunkResolves.splice(0).forEach((resolve) => resolve());
    for (
      let attempt = 0;
      attempt < 20 && pendingChunkResolves.length < 2;
      attempt += 1
    ) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(maxInFlight).toBe(5);

    pendingChunkResolves.splice(0).forEach((resolve) => resolve());
    await processPromise;

    expect(qwen.createJson).toHaveBeenCalledTimes(8);
    expect(maxInFlight).toBe(5);
  });

  it('stores runtime trim errors and recent event logs in internal comment when processing fails', async () => {
    const repository = {
      getOwnedDeepAnalysisReport: jest.fn(async () => ({
        id: 'dar_trim_failure',
        status: 'QUEUED',
        lang: 'en',
        sourceSnapshotObjectKey:
          'deep-analysis/reports/dar_trim_failure/source.json.gz',
        internalComment: null,
      })),
      ...createExecutionMocks(),
    };
    const storage = {
      getObjectBuffer: jest.fn(async () =>
        gzipJson({
          fetchedAt: '2026-03-28T00:00:00Z',
          memoryCount: 4,
          memories: [
            {
              id: 'mem_1',
              content:
                'Prefer structured memory capture and work with Alice Johnson on the dashboard roadmap.',
              createdAt: '2026-03-20T00:00:00Z',
              updatedAt: '2026-03-20T00:00:00Z',
              memoryType: 'insight',
              tags: ['dashboard-roadmap'],
              metadata: null,
            },
            {
              id: 'mem_2',
              content:
                'Every morning Bosn reviews traffic dashboards and prioritizes concise but detailed summaries for the Platform Team.',
              createdAt: '2026-03-21T00:00:00Z',
              updatedAt: '2026-03-21T00:00:00Z',
              memoryType: 'insight',
              tags: ['traffic-ops'],
              metadata: null,
            },
            {
              id: 'mem_3',
              content:
                'Need to automate duplicate cleanup for memory analysis while keeping canonical entries stable.',
              createdAt: '2026-03-22T00:00:00Z',
              updatedAt: '2026-03-22T00:00:00Z',
              memoryType: 'insight',
              tags: ['memory-analysis'],
              metadata: null,
            },
            {
              id: 'mem_4',
              content:
                'Bosn plans to keep dashboard reporting workflows durable and document tradeoffs explicitly.',
              createdAt: '2026-03-23T00:00:00Z',
              updatedAt: '2026-03-23T00:00:00Z',
              memoryType: 'insight',
              tags: ['dashboard-roadmap'],
              metadata: null,
            },
          ],
        }),
      ),
      putJson: jest.fn(async () => undefined),
    };
    const qwen = {
      getConfiguredModel: jest.fn(() => TEST_QWEN_MODEL),
      createJson: jest
        .fn()
        .mockImplementationOnce(async () =>
          createChunkResult({
            parsed: {
              summary: 'dashboard collaboration and reporting routines',
              themes: [
                { name: 'dashboard roadmap', memoryIds: ['mem_1', 'mem_4'] },
              ],
              entities: {
                people: ['Alice Johnson', 'Bosn'],
                teams: ['Platform Team'],
                projects: ['dashboard roadmap'],
                tools: ['React'],
                places: [],
              },
              personaSignals: {
                workingStyle: [
                  'Prefers structured reviews and staged rollout decisions.',
                ],
                goals: ['Keep memory workflows durable.'],
                preferences: ['Concise but information-dense summaries.'],
                constraints: ['Do not delete canonical memories.'],
                decisionSignals: [
                  'Balances speed and correctness in dashboard work.',
                ],
                notableRoutines: ['Reviews dashboards every morning.'],
                contradictionsOrTensions: [
                  'Wants concise output without losing implementation detail.',
                ],
              },
              relationships: [],
            },
          }),
        )
        .mockImplementationOnce(async () => {
          throw new TypeError(
            "Cannot read properties of undefined (reading 'trim')",
          );
        }),
    };
    const processor = new DeepAnalysisReportProcessorService(
      repository as never,
      storage as never,
      qwen as never,
      createConfig() as never,
    );

    const errorSpy = jest
      .spyOn(processor['logger'], 'error')
      .mockImplementation(() => undefined);

    await processor.process({
      messageType: 'deep_report',
      apiKeyFingerprintHex: '01'.repeat(32),
      reportId: 'dar_trim_failure',
      traceId: 'trace_trim_failure',
    });

    expect(errorSpy).toHaveBeenCalled();

    expect(repository.updateDeepAnalysisExecution).toHaveBeenLastCalledWith(
      'dar_trim_failure',
      TEST_FINGERPRINT,
      TEST_LEASE_TOKEN,
      expect.objectContaining({
        status: 'FAILED',
        stage: 'VALIDATE',
        errorCode: 'DEEP_ANALYSIS_PROCESSING_FAILED',
        errorMessage: 'Analysis processing failed. Please retry.',
        internalComment: expect.any(String),
      }),
    );

    const finalCall = (
      repository.updateDeepAnalysisExecution.mock.calls as unknown as Array<
        [string, Buffer, string, { internalComment?: string }]
      >
    ).at(-1);
    const finalInternalComment = JSON.parse(
      String(finalCall?.[3]?.internalComment),
    ) as {
      events: Array<{
        event: string;
        stage: string;
      }>;
      runtimeErrors: Array<{
        stage: string;
        errorMessage: string;
        isTrimError: boolean;
        stack: string | null;
      }>;
    };
    expect(finalInternalComment.events.map((item) => item.event)).toEqual(
      expect.arrayContaining([
        'deep_analysis_process_started',
        'deep_analysis_chunk_analysis_started',
        'deep_analysis_chunk_started',
        'deep_analysis_chunk_completed',
        'deep_analysis_global_synthesis_started',
        'deep_analysis_report_failed',
      ]),
    );
    expect(finalInternalComment.runtimeErrors).toEqual([
      expect.objectContaining({
        stage: 'GLOBAL_SYNTHESIS',
        errorMessage: "Cannot read properties of undefined (reading 'trim')",
        isTrimError: true,
        stack: expect.any(String),
      }),
    ]);
  });

  it('repairs synthesized reports with invalid evidence ids and preserves LLM narrative fields', async () => {
    const repository = {
      getOwnedDeepAnalysisReport: jest.fn(async () => ({
        id: 'dar_validation_failure',
        status: 'QUEUED',
        lang: 'en',
        sourceSnapshotObjectKey:
          'deep-analysis/reports/dar_validation_failure/source.json.gz',
        internalComment: null,
      })),
      ...createExecutionMocks(),
    };
    const storage = {
      getObjectBuffer: jest.fn(async () =>
        gzipJson({
          fetchedAt: '2026-03-28T00:00:00Z',
          memoryCount: 4,
          memories: [
            {
              id: 'mem_1',
              content:
                'Prefer structured memory capture and work with Alice Johnson on the dashboard roadmap.',
              createdAt: '2026-03-20T00:00:00Z',
              updatedAt: '2026-03-20T00:00:00Z',
              memoryType: 'insight',
              tags: ['dashboard-roadmap'],
              metadata: null,
            },
            {
              id: 'mem_2',
              content:
                'Every morning Bosn reviews traffic dashboards and prioritizes concise but detailed summaries for the Platform Team.',
              createdAt: '2026-03-21T00:00:00Z',
              updatedAt: '2026-03-21T00:00:00Z',
              memoryType: 'insight',
              tags: ['traffic-ops'],
              metadata: null,
            },
            {
              id: 'mem_3',
              content:
                'Need to automate duplicate cleanup for memory analysis while keeping canonical entries stable.',
              createdAt: '2026-03-22T00:00:00Z',
              updatedAt: '2026-03-22T00:00:00Z',
              memoryType: 'insight',
              tags: ['memory-analysis'],
              metadata: null,
            },
            {
              id: 'mem_4',
              content:
                'Bosn plans to keep dashboard reporting workflows durable and document tradeoffs explicitly.',
              createdAt: '2026-03-23T00:00:00Z',
              updatedAt: '2026-03-23T00:00:00Z',
              memoryType: 'insight',
              tags: ['dashboard-roadmap'],
              metadata: null,
            },
          ],
        }),
      ),
      putJson: jest.fn(async () => undefined),
    };
    const invalidSynthesisReport = {
      overview: {
        memoryCount: 4,
        deduplicatedMemoryCount: 4,
        generatedAt: '2026-03-28T00:00:05.000Z',
        lang: 'en',
        timeSpan: {
          start: '2026-03-20T00:00:00.000Z',
          end: '2026-03-23T00:00:00.000Z',
        },
      },
      persona: {
        summary:
          'Bosn consistently structures dashboard and automation work around review loops, explicit tradeoffs, and durable operating habits that can survive repeated context switching.',
        workingStyle: ['Uses structured reviews and staged rollout decisions.'],
        goals: ['Keep memory insight workflows durable and actionable.'],
        preferences: ['Concise but information-dense summaries.'],
        constraints: ['Do not delete canonical memories without evidence.'],
        decisionSignals: ['Balances speed and correctness in dashboard work.'],
        notableRoutines: ['Reviews dashboards every morning.'],
        contradictionsOrTensions: [
          'Wants concise output without losing implementation detail.',
        ],
        evidenceHighlights: [
          {
            title: 'Dashboard review',
            detail:
              'Structured review loop around dashboards and prioritization.',
            memoryIds: ['mem_1'],
          },
        ],
      },
      themeLandscape: [
        {
          name: 'dashboard roadmap',
          count: 2,
          description: 'Repeated dashboard planning and reporting work.',
        },
      ],
      entities: {
        people: [
          {
            label: 'Alice Johnson',
            role: 'Partner',
            count: 1,
            evidenceMemoryIds: ['chunk_insight_2'],
          },
        ],
        teams: [
          {
            label: 'Platform Team',
            function: 'Operations',
            count: 1,
            evidenceMemoryIds: ['mem_2'],
          },
        ],
        projects: [
          {
            label: 'dashboard roadmap',
            description: 'Roadmap work',
            count: 2,
            evidenceMemoryIds: ['chunk_insight_3'],
          },
        ],
        tools: [
          {
            label: 'React',
            category: 'frontend',
            count: 1,
            evidenceMemoryIds: ['mem_1'],
          },
        ],
        places: [],
      },
      relationships: [],
      discoveries: [
        {
          id: 'focus:bad-memory',
          kind: 'focus_area' as const,
          title: 'Focus area',
          summary:
            'The report intentionally references a bad memory id for validation diagnostics.',
          confidence: 0.82,
          evidenceMemoryIds: ['missing_mem_1'],
        },
      ],
      quality: {
        duplicateRatio: 0,
        duplicateMemoryCount: 0,
        noisyMemoryCount: 0,
        duplicateClusters: [],
        lowQualityExamples: [],
        coverageGaps: [],
      },
      recommendations: ['Keep the dashboard roadmap well documented.'],
      productSignals: {
        candidateNodes: [],
        candidateEdges: [],
        searchSeeds: ['dashboard roadmap'],
      },
    };
    const qwen = {
      getConfiguredModel: jest.fn(() => TEST_QWEN_MODEL),
      createJson: jest
        .fn()
        .mockImplementationOnce(async () =>
          createChunkResult({
            parsed: {
              summary: 'dashboard collaboration and reporting routines',
              themes: [
                { name: 'dashboard roadmap', memoryIds: ['mem_1', 'mem_4'] },
              ],
              entities: {
                people: ['Alice Johnson', 'Bosn'],
                teams: ['Platform Team'],
                projects: ['dashboard roadmap'],
                tools: ['React'],
                places: [],
              },
              personaSignals: {
                workingStyle: [
                  'Prefers structured reviews and staged rollout decisions.',
                ],
                goals: ['Keep memory workflows durable.'],
                preferences: ['Concise but information-dense summaries.'],
                constraints: ['Do not delete canonical memories.'],
                decisionSignals: [
                  'Balances speed and correctness in dashboard work.',
                ],
                notableRoutines: ['Reviews dashboards every morning.'],
                contradictionsOrTensions: [
                  'Wants concise output without losing implementation detail.',
                ],
              },
              relationships: [],
            },
          }),
        )
        .mockImplementationOnce(async () => ({
          parsed: invalidSynthesisReport,
          usage: {
            model: TEST_QWEN_MODEL,
            promptTokens: 100,
            completionTokens: 40,
            totalTokens: 140,
            usageMissing: false,
          },
          requestMeta: {
            stage: 'global_synthesis' as const,
            success: true,
            requested: true,
            httpStatus: 200,
            parseSucceeded: true,
            errorCode: null,
            errorMessage: null,
            requestedAt: '2026-03-28T00:00:02.000Z',
            finishedAt: '2026-03-28T00:00:03.000Z',
          },
          rawResponse: null,
        })),
    };
    const processor = new DeepAnalysisReportProcessorService(
      repository as never,
      storage as never,
      qwen as never,
      createConfig() as never,
    );

    await processor.process({
      messageType: 'deep_report',
      apiKeyFingerprintHex: '01'.repeat(32),
      reportId: 'dar_validation_failure',
      traceId: 'trace_validation_failure',
    });

    expect(repository.updateDeepAnalysisExecution).toHaveBeenLastCalledWith(
      'dar_validation_failure',
      TEST_FINGERPRINT,
      TEST_LEASE_TOKEN,
      expect.objectContaining({
        status: 'COMPLETED',
        stage: 'COMPLETE',
        internalComment: expect.any(String),
      }),
    );

    expect(storage.putJson).toHaveBeenCalledTimes(1);
    const [, storedReport] = storage.putJson.mock.calls[0] as unknown as [
      string,
      {
        persona: { summary: string };
        themeLandscape: {
          highlights: Array<{ name: string; description: string }>;
        };
        entities: {
          people: Array<{ label: string; evidenceMemoryIds: string[] }>;
          projects: Array<{ label: string; evidenceMemoryIds: string[] }>;
        };
        discoveries: Array<{ title: string; evidenceMemoryIds: string[] }>;
      },
    ];

    expect(storedReport.persona.summary).toBe(
      invalidSynthesisReport.persona.summary,
    );
    expect(storedReport.themeLandscape.highlights).toEqual([
      expect.objectContaining({
        name: 'dashboard roadmap',
        description: 'Repeated dashboard planning and reporting work.',
      }),
    ]);
    expect(storedReport.entities.people).toEqual([
      expect.objectContaining({
        label: 'Alice Johnson',
        evidenceMemoryIds: ['mem_1'],
      }),
    ]);
    expect(storedReport.entities.projects).toEqual([
      expect.objectContaining({
        label: 'dashboard roadmap',
        evidenceMemoryIds: ['mem_1', 'mem_4'],
      }),
    ]);
    expect(storedReport.discoveries).toEqual([
      expect.objectContaining({
        title: 'Focus area',
      }),
    ]);
    const allEvidenceIds = [
      ...storedReport.entities.people.flatMap((item) => item.evidenceMemoryIds),
      ...storedReport.entities.projects.flatMap(
        (item) => item.evidenceMemoryIds,
      ),
      ...storedReport.discoveries.flatMap((item) => item.evidenceMemoryIds),
    ];
    expect(storedReport.discoveries[0]?.evidenceMemoryIds).toEqual(
      expect.arrayContaining(['mem_1', 'mem_4']),
    );
    expect(allEvidenceIds).not.toEqual(
      expect.arrayContaining([
        'chunk_insight_2',
        'chunk_insight_3',
        'missing_mem_1',
      ]),
    );
    expect(
      allEvidenceIds.every((memoryId) =>
        ['mem_1', 'mem_2', 'mem_3', 'mem_4'].includes(memoryId),
      ),
    ).toBe(true);

    const finalCall = (
      repository.updateDeepAnalysisExecution.mock.calls as unknown as Array<
        [string, Buffer, string, { internalComment?: string }]
      >
    ).at(-1);
    const finalInternalComment = JSON.parse(
      String(finalCall?.[3]?.internalComment),
    ) as {
      events: Array<{ event: string }>;
      runtimeErrors: Array<unknown>;
      rawResponses: Array<{
        stage: string;
        reason: string;
        source: string;
        preview: string;
      }>;
    };

    expect(finalInternalComment.events.map((item) => item.event)).toEqual(
      expect.arrayContaining([
        'deep_analysis_report_repaired',
        'deep_analysis_report_completed',
      ]),
    );
    expect(finalInternalComment.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: 'deep_analysis_report_repaired',
          fields: expect.objectContaining({
            invalidEvidenceIdCount: 3,
            invalidEvidenceIdsSample:
              expect.stringContaining('chunk_insight_2'),
          }),
        }),
      ]),
    );
    expect(finalInternalComment.runtimeErrors).toEqual([]);
    expect(finalInternalComment.rawResponses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: 'GLOBAL_SYNTHESIS',
          reason: 'report_repaired',
          source: 'parsed_report',
          preview: expect.stringContaining('chunk_insight_2'),
        }),
      ]),
    );
  });

  it('keeps internal comment audit consistent when chunks finish out of order and one times out', async () => {
    const memories = Array.from({ length: 181 }, (_, index) => ({
      id: `mem_${index + 1}`,
      content: `Audited memory ${index + 1} about dashboards, automation, and collaboration.`,
      createdAt: `2026-03-${String((index % 28) + 1).padStart(2, '0')}T00:00:00Z`,
      updatedAt: `2026-03-${String((index % 28) + 1).padStart(2, '0')}T00:00:00Z`,
      memoryType: 'insight',
      tags: [`audit-${index + 1}`],
      metadata: null,
    }));
    const repository = {
      getOwnedDeepAnalysisReport: jest.fn(async () => ({
        id: 'dar_audit',
        status: 'QUEUED',
        lang: 'en',
        sourceSnapshotObjectKey:
          'deep-analysis/reports/dar_audit/source.json.gz',
        internalComment: null,
      })),
      ...createExecutionMocks(),
    };
    const storage = {
      getObjectBuffer: jest.fn(async () =>
        gzipJson({
          fetchedAt: '2026-03-28T00:00:00Z',
          memoryCount: memories.length,
          memories,
        }),
      ),
      putJson: jest.fn(async () => undefined),
    };
    let firstResolve: (() => void) | undefined;
    let secondResolve: (() => void) | undefined;
    let notifyBothStarted!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      notifyBothStarted = resolve;
    });
    let chunkCallCount = 0;
    const qwen = {
      getConfiguredModel: jest.fn(() => TEST_QWEN_MODEL),
      createJson: jest.fn(async (stage: string) => {
        if (stage === 'global_synthesis') {
          return createSynthesisResult();
        }

        chunkCallCount += 1;
        if (chunkCallCount === 1) {
          await new Promise<void>((resolve) => {
            firstResolve = resolve;
          });
          return createChunkResult({
            index: 1,
            promptTokens: 11,
            completionTokens: 3,
            totalTokens: 14,
          });
        }

        await new Promise<void>((resolve) => {
          secondResolve = resolve;
          notifyBothStarted();
        });
        return createChunkResult({
          index: 2,
          success: false,
          httpStatus: null,
          errorCode: 'QWEN_REQUEST_TIMEOUT',
          errorMessage: 'Qwen request timed out after 120000ms',
          requestedAt: '2026-03-28T00:00:02.000Z',
          finishedAt: '2026-03-28T00:02:02.000Z',
          promptTokens: null,
          completionTokens: null,
          totalTokens: null,
          parsed: null,
        });
      }),
    };
    const processor = new DeepAnalysisReportProcessorService(
      repository as never,
      storage as never,
      qwen as never,
      createConfig() as never,
    );

    const processPromise = processor.process({
      messageType: 'deep_report',
      apiKeyFingerprintHex: '01'.repeat(32),
      reportId: 'dar_audit',
      traceId: 'trace_audit',
    });

    // Snapshot decompression uses the thread pool. A fixed number of event-loop
    // turns can finish before either chunk starts on a busy CI runner.
    await bothStarted;

    secondResolve!();
    await new Promise((resolve) => setImmediate(resolve));
    firstResolve!();
    await processPromise;

    const finalCall = (
      repository.updateDeepAnalysisExecution.mock.calls as unknown as Array<
        [string, Buffer, string, { internalComment?: string; status?: string }]
      >
    ).at(-1);
    expect(finalCall?.[3]?.status).toBe('COMPLETED');
    expect(finalCall?.[3]?.internalComment).toBeTruthy();

    const finalInternalComment = JSON.parse(
      String(finalCall?.[3]?.internalComment),
    ) as {
      aggregate: {
        requestCount: number;
        successCount: number;
        failureCount: number;
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
      };
      calls: Array<{
        stage: string;
        index: number;
        success: boolean;
        errorCode: string | null;
      }>;
      rawResponses: Array<{
        stage: string;
        reason: string;
        source: string;
        preview: string;
      }>;
    };
    expect(finalInternalComment.aggregate).toEqual({
      requestCount: 3,
      successCount: 1,
      failureCount: 2,
      promptTokens: 101,
      completionTokens: 23,
      totalTokens: 124,
    });
    expect(finalInternalComment.calls).toEqual([
      expect.objectContaining({
        stage: 'chunk_analysis',
        index: 1,
        success: true,
        errorCode: null,
      }),
      expect.objectContaining({
        stage: 'chunk_analysis',
        index: 2,
        success: false,
        errorCode: 'QWEN_REQUEST_TIMEOUT',
      }),
      expect.objectContaining({
        stage: 'global_synthesis',
        index: 1,
        success: false,
        errorCode: 'QWEN_JSON_PARSE_FAILED',
      }),
    ]);
    expect(finalInternalComment.rawResponses).toEqual([
      expect.objectContaining({
        stage: 'global_synthesis',
        reason: 'qwen_json_parse_failed',
        source: 'message_content',
        preview: '{"summary": invalid json',
      }),
    ]);
  });

  it('preserves chunk insight order for synthesis even when chunk completions finish out of order', async () => {
    const memories = Array.from({ length: 181 }, (_, index) => ({
      id: `mem_${index + 1}`,
      content: `Ordered memory ${index + 1} about dashboards and automation.`,
      createdAt: `2026-03-${String((index % 28) + 1).padStart(2, '0')}T00:00:00Z`,
      updatedAt: `2026-03-${String((index % 28) + 1).padStart(2, '0')}T00:00:00Z`,
      memoryType: 'insight',
      tags: [`ordered-${index + 1}`],
      metadata: null,
    }));
    const repository = {
      getOwnedDeepAnalysisReport: jest.fn(async () => ({
        id: 'dar_order',
        status: 'QUEUED',
        lang: 'en',
        sourceSnapshotObjectKey:
          'deep-analysis/reports/dar_order/source.json.gz',
        internalComment: null,
      })),
      ...createExecutionMocks(),
    };
    const storage = {
      getObjectBuffer: jest.fn(async () =>
        gzipJson({
          fetchedAt: '2026-03-28T00:00:00Z',
          memoryCount: memories.length,
          memories,
        }),
      ),
      putJson: jest.fn(async () => undefined),
    };
    let chunkCallCount = 0;
    let firstResolve: (() => void) | undefined;
    let secondResolve: (() => void) | undefined;
    const qwen = {
      getConfiguredModel: jest.fn(() => TEST_QWEN_MODEL),
      createJson: jest.fn(
        async (stage: string, _systemPrompt: string, userPrompt: string) => {
          if (stage === 'global_synthesis') {
            const payload = JSON.parse(userPrompt) as {
              chunkInsights: Array<{ summary: string }>;
            };
            expect(payload.chunkInsights.map((item) => item.summary)).toEqual([
              'chunk-1',
              'chunk-2',
            ]);
            return createSynthesisResult();
          }

          chunkCallCount += 1;
          if (chunkCallCount === 1) {
            await new Promise<void>((resolve) => {
              firstResolve = resolve;
            });
            return createChunkResult({
              index: 1,
              parsed: {
                summary: 'chunk-1',
                themes: [],
                entities: {
                  people: [],
                  teams: [],
                  projects: [],
                  tools: [],
                  places: [],
                },
                personaSignals: {
                  workingStyle: ['chunk-1 style'],
                  goals: [],
                  preferences: [],
                  constraints: [],
                  decisionSignals: [],
                  notableRoutines: [],
                  contradictionsOrTensions: [],
                },
                relationships: [],
              },
            });
          }

          await new Promise<void>((resolve) => {
            secondResolve = resolve;
          });
          return createChunkResult({
            index: 2,
            parsed: {
              summary: 'chunk-2',
              themes: [],
              entities: {
                people: [],
                teams: [],
                projects: [],
                tools: [],
                places: [],
              },
              personaSignals: {
                workingStyle: ['chunk-2 style'],
                goals: [],
                preferences: [],
                constraints: [],
                decisionSignals: [],
                notableRoutines: [],
                contradictionsOrTensions: [],
              },
              relationships: [],
            },
          });
        },
      ),
    };
    const processor = new DeepAnalysisReportProcessorService(
      repository as never,
      storage as never,
      qwen as never,
      createConfig() as never,
    );

    const processPromise = processor.process({
      messageType: 'deep_report',
      apiKeyFingerprintHex: '01'.repeat(32),
      reportId: 'dar_order',
      traceId: 'trace_order',
    });

    for (
      let attempt = 0;
      attempt < 20 && (!firstResolve || !secondResolve);
      attempt += 1
    ) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    secondResolve?.();
    await new Promise((resolve) => setImmediate(resolve));
    firstResolve?.();
    await processPromise;
  });
});
