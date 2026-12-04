import { AnalysisJobBatchStatus, AnalysisJobStatus } from '@prisma/client';

import { AnalysisRepository } from './analysis-repository';

function setup(status: AnalysisJobStatus = AnalysisJobStatus.UPLOADING) {
  const job = { id: 'job', status, uploadedBatches: 2, completedBatches: 0, failedBatches: 0,
    expectedTotalBatches: 2, processedMemories: 0, resultVersion: 0, startedAt: null, completedAt: null };
  const batches = [1, 2].map(batchIndex => ({ id: `batch-${batchIndex}`, jobId: 'job', batchIndex,
    status: AnalysisJobBatchStatus.RUNNING as AnalysisJobBatchStatus, payloadHash: 'hash', payloadObjectKey: 'key', memoryCount: 1 }));
  function update(row: object, data: Record<string, unknown>) {
    const record = row as Record<string, unknown>;
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      if (value && typeof value === 'object' && 'increment' in value) record[key] = Number(record[key]) + Number(value.increment);
      else if (value && typeof value === 'object' && 'decrement' in value) record[key] = Number(record[key]) - Number(value.decrement);
      else record[key] = value;
    }
    return { ...record };
  }
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 'job' }]),
    analysisJob: {
      findUniqueOrThrow: jest.fn(async () => ({ ...job })),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => update(job, data)),
    },
    analysisJobBatch: {
      findUnique: jest.fn(async ({ where }: { where: { jobId_batchIndex: { batchIndex: number } } }) =>
        batches.find(b => b.batchIndex === where.jobId_batchIndex.batchIndex) ?? null),
      findUniqueOrThrow: jest.fn(async ({ where }: { where: { jobId_batchIndex: { batchIndex: number } } }) => {
        const batch = batches.find(b => b.batchIndex === where.jobId_batchIndex.batchIndex);
        if (!batch) throw new Error('missing batch');
        return { ...batch };
      }),
      create: jest.fn(),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
        update(batches.find(b => b.id === where.id)!, data)),
    },
  };
  let tail = Promise.resolve();
  const repository = new AnalysisRepository({ $transaction: async (operation: (client: typeof tx) => unknown) => {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await operation(tx); } finally { release(); }
  } } as never);
  return { job, batches, tx, repository };
}
const upload = { jobId: 'job', batchIndex: 1, payloadHash: 'hash', payloadObjectKey: 'key', memoryCount: 1 };
const success = { jobId: 'job', batchIndex: 1, processedMemories: 1, resultCacheKey: 'result', durationMs: 1,
  finalStatus: AnalysisJobStatus.PARTIAL };
const failure = { jobId: 'job', batchIndex: 1, errorCode: 'FAILED', errorMessage: 'failed', retryable: false, receiveCount: 3 };

describe('analysis lifecycle mutations', () => {
  it.each([AnalysisJobStatus.COMPLETED, AnalysisJobStatus.FAILED, AnalysisJobStatus.EXPIRED])(
    'cannot cancel or reopen terminal %s jobs', async status => {
      const { repository, job, tx } = setup(status);
      await expect(repository.cancelJob('job')).rejects.toMatchObject({ code: 'INVALID_JOB_STATUS_TRANSITION' });
      await expect(repository.markJobFinalized('job')).resolves.toMatchObject({ status });
      expect(job.status).toBe(status);
      expect(tx.analysisJob.update).not.toHaveBeenCalled();
    },
  );
  it('keeps cancellation idempotent and ignores late worker outcomes', async () => {
    const { repository, job, tx } = setup();
    await repository.cancelJob('job');
    await repository.cancelJob('job');
    await repository.markBatchSucceeded(success);
    await repository.markBatchFailure(failure);
    expect(job.status).toBe('CANCELLED');
    expect(job.completedBatches).toBe(0);
    expect(tx.analysisJob.update).toHaveBeenCalledTimes(1);
    expect(tx.analysisJobBatch.update).not.toHaveBeenCalled();
  });
  it('does not reset a successful batch on an identical upload', async () => {
    const { repository, job, batches, tx } = setup();
    batches[0]!.status = AnalysisJobBatchStatus.SUCCEEDED;
    const result = await repository.upsertUploadedBatch(upload);
    expect(result.isNewUpload).toBe(false);
    expect(result.batch.status).toBe('SUCCEEDED');
    expect(job.uploadedBatches).toBe(2);
    expect(tx.analysisJobBatch.update).not.toHaveBeenCalled();
  });
  it('rejects a changed payload without changing a batch', async () => {
    const { repository, tx } = setup();
    await expect(repository.upsertUploadedBatch({ ...upload, payloadHash: 'different' }))
      .rejects.toMatchObject({ code: 'BATCH_HASH_MISMATCH' });
    expect(tx.analysisJobBatch.update).not.toHaveBeenCalled();
  });
  it('credits simultaneous duplicate completion only once', async () => {
    const { repository, job, tx } = setup();
    await Promise.all([repository.markBatchSucceeded(success), repository.markBatchSucceeded(success)]);
    expect(job.completedBatches).toBe(1);
    expect(job.processedMemories).toBe(1);
    expect(job.resultVersion).toBe(1);
    expect(tx.analysisJobBatch.update).toHaveBeenCalledTimes(1);
  });
  it('derives final completion from current database counters instead of stale worker snapshots', async () => {
    const { repository, job } = setup();
    await Promise.all([repository.markBatchSucceeded(success), repository.markBatchSucceeded({ ...success, batchIndex: 2 })]);
    expect(job.completedBatches).toBe(2);
    expect(job.status).toBe('COMPLETED');
    await repository.markBatchFailure(failure);
    expect(job.status).toBe('COMPLETED');
    expect(job.failedBatches).toBe(0);
  });
  it('credits final failure once, then permits an explicit retry without reopening successful batches', async () => {
    const { repository, job, batches } = setup();
    await Promise.all([repository.markBatchFailure(failure), repository.markBatchFailure(failure)]);
    expect(job.failedBatches).toBe(1);
    expect(batches[0]!.status).toBe('FAILED');
    await repository.upsertUploadedBatch(upload);
    expect(job.failedBatches).toBe(0);
    expect(batches[0]!.status).toBe('RETRYING');
    await repository.upsertUploadedBatch(upload);
    expect(job.failedBatches).toBe(0);
  });
  it.each([AnalysisJobStatus.CANCELLED, AnalysisJobStatus.COMPLETED, AnalysisJobStatus.FAILED, AnalysisJobStatus.EXPIRED])(
    'prevents upload and worker start on %s jobs', async status => {
      const { repository, tx } = setup(status);
      await expect(repository.upsertUploadedBatch(upload)).rejects.toMatchObject({ code: 'ANALYSIS_JOB_TERMINAL' });
      await expect(repository.markBatchRunning('job', 1)).rejects.toMatchObject({ code: 'ANALYSIS_JOB_TERMINAL' });
      expect(tx.analysisJobBatch.update).not.toHaveBeenCalled();
    },
  );
});
