import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Put, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import type { ProviderId } from '../agents/catalog.js';
import { AdminGuard, CurrentPrincipal, type Principal, PrincipalGuard } from '../auth/principal.js';
import { ApiError } from '../common/api-error.js';
import { PROVIDER_IDS, type ProvidersView } from './provider-registry.js';
import { ProvidersService } from './providers.service.js';

// Every body is a strict object: a field a route does not take is refused, never ignored. There
// is deliberately no field anywhere for an address, a host, a path or a header.
const nothingSchema = z.strictObject({});
const enabledSchema = z.strictObject({ enabled: z.boolean() });
const credentialSchema = z.strictObject({
  // Printable ASCII without spaces, as provider keys are. The bounds only keep nonsense out.
  apiKey: z
    .string()
    .min(20)
    .max(512)
    .regex(/^[\x21-\x7e]+$/),
});

/** Validates a body without echoing any of it: neither a value nor a field name is repeated back. */
function parseBody<Schema extends z.ZodType>(schema: Schema, body: unknown): z.infer<Schema> {
  const result = schema.safeParse(body ?? {});
  if (result.success) return result.data;
  if (result.error.issues.some((issue) => issue.code === 'unrecognized_keys')) {
    throw new ApiError(
      422,
      'field_not_accepted',
      'This request carries a field that cannot be set here. Where a provider is reached, and with which headers, is fixed on the host.',
    );
  }
  throw new ApiError(422, 'invalid_input', 'The request is not valid for this action.');
}

function providerId(value: string): ProviderId {
  const id = PROVIDER_IDS.find((candidate) => candidate === value);
  if (id === undefined) throw new ApiError(404, 'provider_not_found', 'That provider is not supported.');
  return id;
}

/**
 * Providers and their credentials in the control center. Both guards run on every route (the
 * second also counts the request against the administrator's rate limit), and every change is
 * audited by the service. No route returns a credential.
 */
@Controller('admin/providers')
@UseGuards(PrincipalGuard, AdminGuard)
export class ProvidersController {
  constructor(@Inject(ProvidersService) private readonly providers: ProvidersService) {}

  @Get()
  view(): Promise<ProvidersView> {
    return this.providers.view();
  }

  /** Brings a removed provider back. It comes back disabled. */
  @Post(':id/add')
  @HttpCode(200)
  add(@CurrentPrincipal() actor: Principal, @Param('id') id: string, @Body() body: unknown): Promise<ProvidersView> {
    parseBody(nothingSchema, body);
    return this.providers.add(actor, providerId(id));
  }

  @Put(':id')
  setEnabled(@CurrentPrincipal() actor: Principal, @Param('id') id: string, @Body() body: unknown): Promise<ProvidersView> {
    return this.providers.setEnabled(actor, providerId(id), parseBody(enabledSchema, body).enabled);
  }

  @Delete(':id')
  remove(@CurrentPrincipal() actor: Principal, @Param('id') id: string, @Body() body: unknown): Promise<ProvidersView> {
    parseBody(nothingSchema, body);
    return this.providers.remove(actor, providerId(id));
  }

  /** Stores a credential or replaces the stored one. The only place a credential value is accepted. */
  @Put(':id/credential')
  setCredential(@CurrentPrincipal() actor: Principal, @Param('id') id: string, @Body() body: unknown): Promise<ProvidersView> {
    return this.providers.setCredential(actor, providerId(id), parseBody(credentialSchema, body).apiKey);
  }

  @Delete(':id/credential')
  revokeCredential(@CurrentPrincipal() actor: Principal, @Param('id') id: string, @Body() body: unknown): Promise<ProvidersView> {
    parseBody(nothingSchema, body);
    return this.providers.revokeCredential(actor, providerId(id));
  }

  @Post(':id/test')
  @HttpCode(200)
  test(@CurrentPrincipal() actor: Principal, @Param('id') id: string, @Body() body: unknown): Promise<ProvidersView> {
    parseBody(nothingSchema, body);
    return this.providers.test(actor, providerId(id));
  }

  @Post(':id/discover')
  @HttpCode(200)
  discover(@CurrentPrincipal() actor: Principal, @Param('id') id: string, @Body() body: unknown): Promise<ProvidersView> {
    parseBody(nothingSchema, body);
    return this.providers.discover(actor, providerId(id));
  }
}
