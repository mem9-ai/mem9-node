import type { Prisma } from '@prisma/client';

import { AnalysisRepository } from './analysis-repository';

const fingerprint = Buffer.alloc(32, 1);
const jobInput = { fingerprint, dateRangeStart: new Date(), dateRangeEnd: new Date(),
  expectedTotalMemories: 2, expectedTotalBatches: 2, batchSize: 1, pipelineVersion: 'v1',
  taxonomyVersion: 'v1', llmEnabled: false, expiresAt: new Date() };
const reportInput = { fingerprint, templateId: 'memory_analysis', startTime: new Date(),
  endTime: new Date(), renderStatus: 'queued', memoryCount: 1 };

function setup() {
  let tail = Promise.resolve();
  let activeJobs = 0;
  let reportCount = 0;
  let running = false;
  const tx = {
    $queryRaw: jest.fn<Promise<{ id: string; planCode: string }[]>, [Prisma.Sql]>()
      .mockResolvedValue([{ id: 'owner', planCode: 'default' }]),
    rateLimitPolicy: { findUnique: jest.fn().mockResolvedValue({ enabled: true, maxActiveJobs: 1 }) },
    analysisJob: {
      count: jest.fn(async () => activeJobs),
      create: jest.fn(async () => { activeJobs++; return { id: `job-${activeJobs}` }; }),
    },
    memoryReport: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      findFirst: jest.fn(async () => running ? { reportId: 1 } : null),
      count: jest.fn(async () => reportCount),
      create: jest.fn(async () => { reportCount++; running = true; return { reportId: reportCount }; }),
    },
  };
  const prisma = {
    $executeRawUnsafe: jest.fn(),
    $transaction: jest.fn(async (operation: (value: typeof tx) => unknown) => {
      // Model owner-row exclusion across transactions. Real MySQL coverage lives in CI.
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>(resolve => { release = resolve; });
      await previous;
      try { return await operation(tx); } finally { release(); }
    }),
  };
  return { tx, prisma, repository: new AnalysisRepository(prisma as never),
    setReportCount: (count: number) => { reportCount = count; } };
}

describe('atomic admission', () => {
  it('admits only one of simultaneous jobs at the active limit', async () => {
    const { tx, repository } = setup();
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => repository.createJob(jobInput)));
    expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    for (const result of results) if (result.status === 'rejected') {
      expect(result.reason).toMatchObject({ code: 'MAX_ACTIVE_JOBS_EXCEEDED' });
    }
    expect(tx.analysisJob.create).toHaveBeenCalledTimes(1);
    expect(tx.analysisJob.count.mock.invocationCallOrder[0]).toBeGreaterThan(tx.$queryRaw.mock.invocationCallOrder[0]!);
  });

  it('admits one report when simultaneous requests saw no active report', async () => {
    const { tx, repository } = setup();
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => repository.createMemoryAnalysisReport(reportInput)));
    expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect(tx.memoryReport.create).toHaveBeenCalledTimes(1);
    for (const result of results) if (result.status === 'rejected') {
      expect(result.reason).toMatchObject({ code: 'DEEP_ANALYSIS_ALREADY_RUNNING' });
    }
  });

  it('rechecks daily usage at insertion time and retains failed usage', async () => {
    const { repository, tx, setReportCount } = setup();
    setReportCount(10);
    await expect(repository.createMemoryAnalysisReport(reportInput)).rejects.toMatchObject({ code: 'DEEP_ANALYSIS_DAILY_LIMIT' });
    expect(tx.memoryReport.create).not.toHaveBeenCalled();
  });

  it('locks the exact active tenant before quota reads and never runs DDL', async () => {
    const { repository, tx, prisma } = setup();
    await repository.createMemoryAnalysisReport(reportInput);
    const query = tx.$queryRaw.mock.calls[0]![0];
    expect(query.sql).toContain('FOR UPDATE');
    expect(query.sql).toContain("status = 'ACTIVE'");
    expect(query.values).toContainEqual(new Uint8Array(fingerprint));
    expect(prisma.$executeRawUnsafe).not.toHaveBeenCalled();
    expect(tx.memoryReport.findFirst).toHaveBeenCalledWith({ where: {
      apiKeyFingerprint: new Uint8Array(fingerprint), templateId: 'memory_analysis', renderStatus: { in: ['queued', 'running'] },
    } });
  });

  it.each(['job', 'report'])('rejects a missing or disabled owner for %s admission', async kind => {
    const { repository, tx } = setup();
    tx.$queryRaw.mockResolvedValue([]);
    await expect(kind === 'job' ? repository.createJob(jobInput) : repository.createMemoryAnalysisReport(reportInput))
      .rejects.toMatchObject({ code: 'API_KEY_DISABLED' });
    expect(tx.analysisJob.create).not.toHaveBeenCalled();
    expect(tx.memoryReport.create).not.toHaveBeenCalled();
  });

  it('expires only stale active rows with tenant predicates under the admission lock', async () => {
    const { repository, tx } = setup();
    await repository.createMemoryAnalysisReport(reportInput);
    expect(tx.memoryReport.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
      apiKeyFingerprint: new Uint8Array(fingerprint), templateId: 'memory_analysis', OR: [
        { renderStatus: 'queued', generatedAt: { lt: expect.any(Date) as unknown } },
        { renderStatus: 'running', OR: [
          { startedAt: { lt: expect.any(Date) as unknown } },
          { startedAt: null, generatedAt: { lt: expect.any(Date) as unknown } },
        ] },
      ],
    } }));
  });
});

describe('bounded report list', () => {
  it('orders ties consistently and bounds the database query', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const repository = new AnalysisRepository({ memoryReport: { findMany } } as never);
    await repository.listMemoryAnalysisReportsByTemplateId(fingerprint, 'memory_analysis', 25, 50);
    expect(findMany).toHaveBeenCalledWith({
      where: { apiKeyFingerprint: new Uint8Array(fingerprint), templateId: 'memory_analysis' },
      orderBy: [{ generatedAt: 'desc' }, { reportId: 'desc' }], take: 25, skip: 50,
    });
  });
  it.each([0, -1, 101, Infinity, 1.5])('rejects invalid internal page size %s', async limit => {
    const findMany = jest.fn();
    const repository = new AnalysisRepository({ memoryReport: { findMany } } as never);
    await expect(repository.listMemoryAnalysisReportsByTemplateId(fingerprint, 'memory_analysis', limit))
      .rejects.toMatchObject({ code: 'INVALID_PAGINATION' });
    expect(findMany).not.toHaveBeenCalled();
  });
});
