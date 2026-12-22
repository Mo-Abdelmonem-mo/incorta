import type { Server } from 'node:http';

export interface GuardOptions {
  /** Marks what was created through one guard. Two installations on one Docker need two values. */
  scope: string;
  images: { sandbox: string[]; sidecar: string[]; execd: string[] };
  publishHost: string;
  portMin: number;
  portMax: number;
}

export const SCOPE_LABEL: string;

export class Refused extends Error {
  readonly status: number;
}

export function checkContainer(name: string | null, body: unknown, options: GuardOptions): { body: Record<string, unknown>; joins: string | undefined };

export function checkVolume(body: unknown, options: GuardOptions): Record<string, unknown>;

export function scopedFilters(raw: string | null, options: GuardOptions): string;

export function createDockerGuard(options: GuardOptions & { dockerSocket: string; log?: (line: string) => void }): Server;
