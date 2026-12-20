import type { Server } from 'node:http';

export function createRegistryProxy(options: {
  upstream: string;
  publicUrl: string;
  requestsPerMinute: number;
  log?: (line: string) => void;
}): Server;
