import './instrument';
import 'reflect-metadata';

import type { IncomingMessage } from 'node:http';
import type { Http2ServerRequest } from 'node:http2';

import { loadApiIngressConfig, loadConfig } from '@mem9/config';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Logger } from 'nestjs-pino';

import { AppModule } from './app.module';
import { installApiDocumentation } from './common/api-documentation';
import { AppExceptionFilter } from './common/app-exception.filter';
import { installPreAuthThrottle } from './common/pre-auth-throttle';
import { resolveRequestId } from './common/request-id';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const ingress = loadApiIngressConfig();
  const adapter = new FastifyAdapter({
    logger: false,
    bodyLimit: config.analysis.maxBatchBytes * 2,
    requestIdHeader: false,
    trustProxy: ingress.trustedProxyCidrs.length > 0 ? ingress.trustedProxyCidrs : false,
    genReqId: (request: IncomingMessage | Http2ServerRequest) =>
      resolveRequestId(request.headers['x-request-id']),
  });
  installPreAuthThrottle(adapter.getInstance(), ingress);
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    adapter,
    {
      bufferLogs: true,
    },
  );
  const logger = app.get(Logger);

  app.useLogger(logger);
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidUnknownValues: true,
    }),
  );
  app.useGlobalFilters(new AppExceptionFilter());

  installApiDocumentation(app, config.app.env);
  await app.listen(config.app.port, '0.0.0.0');
}

void bootstrap();
