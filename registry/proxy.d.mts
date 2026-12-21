import type { Server } from 'node:http';

export function createRegistryProxy(options: {
  upstream: string;
  publicUrl: string;
  tokenSecret: string;
  requestsPerMinute: number;
  maxConcurrent?: number;
  maxQueued?: number;
  log?: (line: string) => void;
}): Server;

export function clientPrefix(tokenSecret: string, clientId: string): string;

export function replaceInStream(from: string, to: string): (chunk: Buffer | null) => Buffer;
