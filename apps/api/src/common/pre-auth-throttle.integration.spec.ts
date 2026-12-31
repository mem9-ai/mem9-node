import { APP_CONFIG, loadApiIngressConfig } from '@mem9/config';
import { deriveApiKeyFingerprint } from '@mem9/shared';
import { Controller, Get } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

import { HealthController } from '../health.controller';

import { ApiAccessGuard } from './api-access.guard';
import { ApiKeyAuthService } from './api-key-auth.service';
import { ApiKeyGuard } from './api-key.guard';
import { AppExceptionFilter } from './app-exception.filter';
import { HealthService } from './health.service';
import { installPreAuthThrottle } from './pre-auth-throttle';
import { RateLimitGuard } from './rate-limit.guard';

@Controller('v1/protected')
class ProtectedController {
  @Get()
  get() {
    return { ok: true };
  }
}

describe('pre-authentication integration with Nest guards', () => {
  it('protects undecorated handlers by default and leaves both health probes public', async () => {
    const authenticate = jest.fn();
    const rateLimit = jest.fn().mockResolvedValue(true);
    const module = await Test.createTestingModule({
      controllers: [ProtectedController, HealthController],
      providers: [
        { provide: APP_GUARD, useClass: ApiAccessGuard },
        ApiKeyGuard,
        { provide: RateLimitGuard, useValue: { canActivate: rateLimit } },
        { provide: ApiKeyAuthService, useValue: { authenticate } },
        { provide: APP_CONFIG, useValue: {} },
        { provide: HealthService, useValue: {
          getLiveness: () => ({ status: 'ok' }),
          getReadiness: () => ({ status: 'ready' }),
        } },
      ],
    }).compile();
    const app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.useGlobalFilters(new AppExceptionFilter());
    try {
      await app.init();
      const denied = await app.inject({ url: '/v1/protected' });
      expect(denied.statusCode).toBe(401);
      expect(denied.json()).toMatchObject({ code: 'API_KEY_REQUIRED' });
      for (const url of ['/health/live', '/health/ready']) {
        for (const method of ['GET', 'HEAD'] as const) {
          expect((await app.inject({ method, url })).statusCode).toBe(200);
        }
      }
      expect(authenticate).not.toHaveBeenCalled();
      expect(rateLimit).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('keeps admitted identity unchanged and stops the next key before the real auth guard', async () => {
    const pepper = 'unchanged-test-pepper-1234567890';
    const authenticate = jest
      .fn()
      .mockResolvedValue({
        id: 'subject',
        status: 'ACTIVE',
        planCode: 'default',
      });
    const rateLimit = jest.fn().mockResolvedValue(true);
    const module = await Test.createTestingModule({
      controllers: [ProtectedController],
      providers: [
        { provide: APP_GUARD, useClass: ApiAccessGuard },
        ApiKeyGuard,
        { provide: RateLimitGuard, useValue: { canActivate: rateLimit } },
        { provide: ApiKeyAuthService, useValue: { authenticate } },
        { provide: APP_CONFIG, useValue: { app: { pepper } } },
      ],
    }).compile();
    const adapter = new FastifyAdapter();
    installPreAuthThrottle(
      adapter.getInstance(),
      { ...loadApiIngressConfig({}), ipBurst: 1 },
      () => 0,
    );
    const app = module.createNestApplication<NestFastifyApplication>(adapter);
    try {
      await app.init();
      const first = await app.inject({
        url: '/v1/protected',
        headers: { 'x-mem9-api-key': 'existing-key' },
      });
      expect(first.statusCode).toBe(200);
      expect(authenticate).toHaveBeenCalledWith(
        expect.objectContaining({
          rawApiKey: 'existing-key',
          fingerprint: deriveApiKeyFingerprint(pepper, 'existing-key'),
        }),
      );
      const second = await app.inject({
        url: '/v1/protected',
        headers: { 'x-mem9-api-key': 'rotated-forged-key' },
      });
      expect(second.statusCode).toBe(429);
      expect(authenticate).toHaveBeenCalledTimes(1);
      expect(rateLimit).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});
