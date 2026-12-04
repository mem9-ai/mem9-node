'use strict';
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { AnalysisRepository } = require('../packages/shared/dist/shared/src/analysis-repository.js');
const { PrismaService } = require('../packages/shared/dist/shared/src/prisma.service.js');

const url = new URL(process.env.DATABASE_URL || '');
assert(['localhost', '127.0.0.1', 'mysql'].includes(url.hostname) && url.pathname === '/mem9_security_test',
  'This test only runs against an isolated local mem9_security_test database');
const prisma = new PrismaService();
const repository = new AnalysisRepository(prisma);
const owner = randomBytes(32);
const suffix = randomBytes(5).toString('hex');
const planCode = `security-${suffix}`;
const reportInput = { fingerprint: owner, templateId: 'memory_analysis', startTime: new Date(),
  endTime: new Date(), renderStatus: 'queued', memoryCount: 1 };
const jobInput = { fingerprint: owner, dateRangeStart: new Date(), dateRangeEnd: new Date(),
  expectedTotalMemories: 2, expectedTotalBatches: 2, batchSize: 1, pipelineVersion: 'v1',
  taxonomyVersion: 'v1', llmEnabled: false, expiresAt: new Date(Date.now() + 3600000) };

async function main() {
  await prisma.rateLimitPolicy.create({ data: { id: planCode, planCode, rpmLimit: 120,
    dailyLimit: 100, burstLimit: 10, maxActiveJobs: 1, maxBatchesPerJob: 10 } });
  await prisma.apiKeySubject.create({ data: { id: `owner-${suffix}`, apiKeyFingerprint: owner, planCode, status: 'ACTIVE' } });
  const jobs = await Promise.allSettled(Array.from({ length: 8 }, () => repository.createJob(jobInput)));
  assert.equal(jobs.filter(x => x.status === 'fulfilled').length, 1);
  for (const r of jobs) if (r.status === 'rejected') assert.equal(r.reason.code, 'MAX_ACTIVE_JOBS_EXCEEDED');
  const job = await prisma.analysisJob.findFirstOrThrow({ where: { apiKeyFingerprint: owner } });
  const upload = { jobId: job.id, batchIndex: 1, payloadHash: 'a'.repeat(64), payloadObjectKey: 'test', memoryCount: 1 };
  await Promise.all([repository.upsertUploadedBatch(upload), repository.upsertUploadedBatch(upload)]);
  assert.equal((await repository.getJob(job.id)).uploadedBatches, 1);
  await repository.upsertUploadedBatch({ ...upload, batchIndex: 2 });
  await repository.markBatchRunning(job.id, 1);
  const success = { jobId: job.id, batchIndex: 1, processedMemories: 1, resultCacheKey: 'test', durationMs: 1, finalStatus: 'PARTIAL' };
  await Promise.all([repository.markBatchSucceeded(success), repository.markBatchSucceeded(success)]);
  assert.equal((await repository.getJob(job.id)).completedBatches, 1);
  await repository.upsertUploadedBatch(upload);
  assert.equal((await repository.getBatch(job.id, 1)).status, 'SUCCEEDED');
  await repository.markBatchSucceeded({ ...success, batchIndex: 2 });
  assert.equal((await repository.getJob(job.id)).status, 'COMPLETED');
  await assert.rejects(repository.cancelJob(job.id), { code: 'INVALID_JOB_STATUS_TRANSITION' });
  await repository.markBatchFailure({ jobId: job.id, batchIndex: 1, errorCode: 'late', errorMessage: 'late', retryable: false, receiveCount: 3 });
  assert.equal((await repository.getJob(job.id)).status, 'COMPLETED');

  const reports = await Promise.allSettled(Array.from({ length: 8 }, () => repository.createMemoryAnalysisReport(reportInput)));
  assert.equal(reports.filter(x => x.status === 'fulfilled').length, 1);
  for (const r of reports) if (r.status === 'rejected') assert.equal(r.reason.code, 'DEEP_ANALYSIS_ALREADY_RUNNING');
  await prisma.memoryReport.updateMany({ where: { apiKeyFingerprint: owner }, data: { renderStatus: 'success' } });
  for (let i = 0; i < 9; i++) {
    const report = await repository.createMemoryAnalysisReport(reportInput);
    await repository.updateMemoryAnalysisReport(report.reportId, owner, { renderStatus: 'success' });
  }
  await assert.rejects(repository.createMemoryAnalysisReport(reportInput), { code: 'DEEP_ANALYSIS_DAILY_LIMIT' });
  assert.equal((await repository.listMemoryAnalysisReportsByTemplateId(owner, 'memory_analysis', 3, 3)).length, 3);
  const grants = await prisma.$queryRawUnsafe('SHOW GRANTS');
  assert(grants.every(row => Object.values(row).every(value => !/ALL PRIVILEGES|CREATE|ALTER|DROP/i.test(String(value)))),
    'Runtime verification must use a DML-only database user');
  console.log('MySQL concurrency, lifecycle, pagination and DML-only runtime checks passed.');
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  await prisma.analysisJob.deleteMany({ where: { apiKeyFingerprint: owner } });
  await prisma.memoryReport.deleteMany({ where: { apiKeyFingerprint: owner } });
  await prisma.apiKeySubject.deleteMany({ where: { apiKeyFingerprint: owner } });
  await prisma.rateLimitPolicy.deleteMany({ where: { planCode } });
  await prisma.$disconnect();
});
