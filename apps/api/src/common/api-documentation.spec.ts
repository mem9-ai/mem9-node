import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';

import { installApiDocumentation } from './api-documentation';

@Controller('health')
class HealthController {
  @Get()
  public health() { return { ok: true }; }
}

@Module({ controllers: [HealthController] })
class TestModule {}

describe('API documentation exposure', () => {
  it.each(['production', 'development', 'test'] as const)(
    'serves documentation only outside production (%s)', async (environment) => {
      const app = await NestFactory.create<NestFastifyApplication>(
        TestModule, new FastifyAdapter(), { logger: false },
      );
      try {
        installApiDocumentation(app, environment);
        await app.init();
        await app.getHttpAdapter().getInstance().ready();
        const server = app.getHttpAdapter().getInstance();
        expect((await server.inject('/health')).statusCode).toBe(200);
        for (const url of ['/docs', '/docs-json', '/docs-yaml']) {
          const response = await server.inject(url);
          expect(response.statusCode).toBe(environment === 'production' ? 404 : 200);
        }
      } finally {
        await app.close();
      }
    },
  );
});
