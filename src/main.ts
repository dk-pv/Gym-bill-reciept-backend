import { existsSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module.js';
import { APP_OPTIONS, configureApp } from './app.setup.js';

// Local development reads backend/.env; hosts inject real environment variables (which win).
if (existsSync('.env')) process.loadEnvFile('.env');

const app = await NestFactory.create<NestExpressApplication>(
  AppModule,
  APP_OPTIONS,
);
const config = configureApp(app);

if (config.swaggerEnabled) {
  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('Gym Billing API')
      .setVersion('1.0')
      .setDescription(
        'Phase 1 has no login: every route is open to anything that can reach the API, so ' +
          'never expose it publicly without an approved access-control strategy. Requests ' +
          'that change data need the header "x-csrf-protection: 1".',
      )
      .build(),
  );
  SwaggerModule.setup('api/docs', app, document);
}

// Bind to 0.0.0.0 on the host-assigned PORT (falling back to 4000 locally) so cloud hosts like Render detect the open port.
const port = Number(process.env.PORT) || 4000;
await app.listen(port, '0.0.0.0');
