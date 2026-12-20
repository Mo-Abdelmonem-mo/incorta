import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { APP_CONFIG, type AppConfig } from './config/app-config.js';

const envFile = fileURLToPath(new URL('../../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const app = await NestFactory.create(AppModule);
const config = app.get<AppConfig>(APP_CONFIG);

app.setGlobalPrefix('api');
app.enableCors({ origin: config.webOrigin });
app.enableShutdownHooks();

// Local development only: never listen beyond loopback.
await app.listen(config.apiPort, '127.0.0.1');
