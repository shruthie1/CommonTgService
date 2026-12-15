import { setProcessListeners, setShutdownHandler } from './processListeners';
setProcessListeners();
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import * as express from 'express';
import { AppModule } from './app.module';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ValidationPipe } from '@nestjs/common';
import * as fs from 'fs';
import { Logger } from './utils';
import { ExceptionsFilter } from './interceptors/Exception-filter';
import { TimeoutInterceptor } from './interceptors/timeout.interceptor';
import { getApiKey } from './utils/apiKey';
import { configureMongooseDebug } from './mongoose-debug';

async function bootstrap() {
  try {
    const app = await NestFactory.create(AppModule, { bodyParser: false });
    app.use(express.json({ limit: '6mb' }));
    app.use(express.urlencoded({ extended: true, limit: '6mb' }));
    const config = new DocumentBuilder()
      .setTitle('NestJS and Express API')
      .setDescription('API documentation')
      .setVersion('1.0')
      .addApiKey(
        { type: 'apiKey', name: 'x-api-key', in: 'header' },
        'x-api-key', // Security name must match everywhere
      )
      .build();


    app.enableCors({
      allowedHeaders: "*",
      origin: "*"
    });
    const document = SwaggerModule.createDocument(app, config, {
      deepScanRoutes: true,
    });

    document.components ??= {};
    document.components.securitySchemes ??= {};
    document.security = [{ 'x-api-key': [] }]; // Global security requirement
    fs.writeFileSync('./swagger-spec.json', JSON.stringify(document, null, 2));
    SwaggerModule.setup('apim', app, document,
      {
        swaggerOptions: {
          persistAuthorization: true,
          authAction: {
            'x-api-key': {
              name: 'x-api-key',
              schema: { type: 'apiKey', in: 'header', name: 'x-api-key' },
              value: getApiKey(),
            },
          },
        },
      }
    );
    configureMongooseDebug();
    app.useGlobalFilters(new ExceptionsFilter());
    app.useGlobalInterceptors(new TimeoutInterceptor(60000));
    app.useGlobalPipes(new ValidationPipe({
      transform: true,
      // whitelist: true,
      // forbidNonWhitelisted: true,
      transformOptions: {
        enableImplicitConversion: true
      },
      // validationError: {
      //   target: false,
      //   value: undefined
      // }
    }));


    // Route OS signals through a SINGLE graceful shutdown: our processListeners handler awaits
    // app.close() (which runs NestJS onModuleDestroy: Mongo close, interval cleanup, shutdown
    // notification) before process.exit. We intentionally do NOT call app.enableShutdownHooks()
    // — that registers Nest's own competing signal listeners, which would run onModuleDestroy a
    // second time concurrently with ours. One deterministic path only.
    setShutdownHandler(async () => {
      await app.close();
    });

    await app.init();
    await app.listen(process.env.PORT || 9002);
    console.log(`Application is running on: http://localhost:${process.env.PORT || 9002}`);
  } catch (error) {
    console.error('Error during application bootstrap:', error);
    process.exit(1);
  }
}
bootstrap();
