import { existsSync } from 'node:fs';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module.js';
import { APP_OPTIONS, configureApp } from './app.setup.js';
import {
  attachGracefulShutdown,
  configureHttpTimeouts,
} from './common/shutdown.js';

// Local development reads backend/.env; hosts inject real environment variables (which win).
if (existsSync('.env')) process.loadEnvFile('.env');

const log = new Logger('Bootstrap');
const app = await NestFactory.create<NestExpressApplication>(
  AppModule,
  APP_OPTIONS,
);
// Signal hooks are managed explicitly below to guarantee single, bounded graceful shutdown.
const config = configureApp(app, { enableShutdownHooks: false });

if (config.swaggerEnabled) {
  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('Gym Billing API')
      .setVersion('1.0')
      .setDescription(
        'Authenticated REST API for the BAR N BOX Gym Billing and Member Management System. ' +
          'Protected routes require an HttpOnly JWT session cookie (ADMIN or STAFF role). ' +
          'State-changing requests require the header "x-csrf-protection: 1" and an allowed Origin.',
      )
      .build(),
  );
  SwaggerModule.setup('api/docs', app, document);
}

// Bind to 0.0.0.0 on the validated PORT (falling back to 4000 locally) so cloud hosts like Render detect the open port.
const server = await app.listen(config.port, '0.0.0.0');
configureHttpTimeouts(server);
attachGracefulShutdown(app);
log.log(`API listening on 0.0.0.0:${config.port} (prefix /api/v1)`);
