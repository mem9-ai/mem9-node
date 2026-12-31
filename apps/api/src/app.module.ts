import { loadConfig, APP_CONFIG } from '@mem9/config';
import {
  AnalysisRepository,
  AwsClientFactory,
  GoVerifyService,
  PrismaService,
  RateLimitWindowService,
  RedisService,
  S3PayloadStorageService,
  SqsQueueService,
  TaxonomyCacheService,
} from '@mem9/shared';
import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { SentryModule } from '@sentry/nestjs/setup';
import { LoggerModule } from 'nestjs-pino';

import { AnalysisJobsController } from './analysis-jobs.controller';
import { AnalysisJobsService } from './analysis-jobs.service';
import { ApiAccessGuard } from './common/api-access.guard';
import { ApiKeyAuthService } from './common/api-key-auth.service';
import { ApiKeyGuard } from './common/api-key.guard';
import { HealthService } from './common/health.service';
import { RateLimitGuard } from './common/rate-limit.guard';
import { RequestAuditInterceptor } from './common/request-audit.interceptor';
import { DeepAnalysisDuplicateOpsService } from './deep-analysis-duplicate-ops.service';
import { DeepAnalysisRecoveryService } from './deep-analysis-recovery.service';
import { DeepAnalysisSourcePreparationService } from './deep-analysis-source-preparation.service';
import { DeepAnalysisController } from './deep-analysis.controller';
import { DeepAnalysisService } from './deep-analysis.service';
import { HealthController } from './health.controller';
import { Mem9SourceService } from './mem9-source.service';
import { MemoryAnalysisReportCleanupService } from './memory-analysis/memory-analysis-report-cleanup.service';
import { MemoryAnalysisController } from './memory-analysis/memory-analysis.controller';
import { MemoryAnalysisService } from './memory-analysis/memory-analysis.service';
import { UserProfileController } from './user-profile.controller';
import { UserProfileService } from './user-profile.service';

const appConfig = loadConfig();

@Module({
  imports: [
    SentryModule.forRoot(),
    LoggerModule.forRoot({
      pinoHttp: {
        level: appConfig.app.logLevel,
        redact: {
          paths: ['req.headers.x-mem9-api-key', 'req.headers.authorization'],
          censor: '[REDACTED]',
        },
        transport:
          appConfig.app.env === 'development'
            ? {
                target: 'pino-pretty',
                options: {
                  singleLine: true,
                  translateTime: 'SYS:standard',
                },
              }
            : undefined,
      },
    }),
  ],
  controllers: [
    AnalysisJobsController,
    DeepAnalysisController,
    MemoryAnalysisController,
    UserProfileController,
    HealthController,
  ],
  providers: [
    {
      provide: APP_CONFIG,
      useValue: appConfig,
    },
    PrismaService,
    RedisService,
    AnalysisRepository,
    AwsClientFactory,
    S3PayloadStorageService,
    SqsQueueService,
    TaxonomyCacheService,
    GoVerifyService,
    RateLimitWindowService,
    AnalysisJobsService,
    DeepAnalysisService,
    DeepAnalysisDuplicateOpsService,
    DeepAnalysisSourcePreparationService,
    DeepAnalysisRecoveryService,
    Mem9SourceService,
    MemoryAnalysisReportCleanupService,
    MemoryAnalysisService,
    UserProfileService,
    { provide: APP_GUARD, useClass: ApiAccessGuard },
    ApiKeyGuard,
    ApiKeyAuthService,
    RateLimitGuard,
    HealthService,
    {
      provide: APP_INTERCEPTOR,
      useClass: RequestAuditInterceptor,
    },
  ],
})
export class AppModule {}
