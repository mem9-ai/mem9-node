import type { AppConfig } from '@mem9/config';
import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

export function installApiDocumentation(app: INestApplication, environment: AppConfig['app']['env']): void {
  // Do not register the UI or either raw schema route in deployed production.
  if (environment === 'production') return;

  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('Memories Dashboard Analysis Service')
      .setDescription(
        'Async dashboard analysis backend for MEM9 browser-uploaded memories.',
      )
      .setVersion('1.0.0')
      .addApiKey(
        {
          type: 'apiKey',
          in: 'header',
          name: 'x-mem9-api-key',
        },
        'x-mem9-api-key',
      )
      .build(),
  );

  SwaggerModule.setup('docs', app, document);
}
