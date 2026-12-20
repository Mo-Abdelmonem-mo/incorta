import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { APP_CONFIG, type AppConfig } from './config/app-config.js';
import { Database } from './database/database.js';

const envFile = fileURLToPath(new URL('../../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const app = await NestFactory.create(AppModule);
const config = app.get<AppConfig>(APP_CONFIG);

// Before the application is initialised: start-up recovery reads the turns table.
await app.get(Database).migrate();

app.setGlobalPrefix('api');
app.enableCors({ origin: config.webOrigins, credentials: true });
app.enableShutdownHooks();

// Local development only: never listen beyond loopback.
await app.listen(config.apiPort, '127.0.0.1');
