import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AdminGuard, CurrentPrincipal, type Principal, PrincipalGuard } from '../auth/principal.js';
import { parseInput } from '../common/api-error.js';
import { UsersService, type UsersView } from './users.service.js';

const createSchema = z.object({ email: z.string().trim().max(200).regex(/^[^@\s]+@[^@\s]+$/, 'That is not an e-mail address.') });
const statusSchema = z.object({ enabled: z.boolean() });
// The key must be there: a body without it must not read as "remove the limit". Null removes it.
const spendLimitSchema = z.object({ limitMicroUsd: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable() });

/**
 * Accounts in the control center. Both guards run on every route. Nothing here takes a role
 * or a password from the request: the role is always `user`, and passwords are made by the server.
 */
@Controller('admin/users')
@UseGuards(PrincipalGuard, AdminGuard)
export class UsersController {
  constructor(@Inject(UsersService) private readonly users: UsersService) {}

  @Get()
  list(): Promise<UsersView> {
    return this.users.list();
  }

  @Post()
  create(@CurrentPrincipal() actor: Principal, @Body() body: unknown): Promise<{ id: string; email: string; password: string }> {
    return this.users.create(actor, parseInput(createSchema, body).email);
  }

  @Put(':userId/status')
  @HttpCode(204)
  async setStatus(@CurrentPrincipal() actor: Principal, @Param('userId') userId: string, @Body() body: unknown): Promise<void> {
    await this.users.setEnabled(actor, userId, parseInput(statusSchema, body).enabled);
  }

  /** The account's own spending limit: this application's accounting, not a cap at the provider. Any account, administrators included. */
  @Put(':userId/spend-limit')
  @HttpCode(204)
  async setSpendLimit(@CurrentPrincipal() actor: Principal, @Param('userId') userId: string, @Body() body: unknown): Promise<void> {
    await this.users.setSpendLimit(actor, userId, parseInput(spendLimitSchema, body).limitMicroUsd);
  }

  @Post(':userId/password-reset')
  @HttpCode(200)
  resetPassword(@CurrentPrincipal() actor: Principal, @Param('userId') userId: string): Promise<{ password: string }> {
    return this.users.resetPassword(actor, userId);
  }

  @Post(':userId/sessions/revoke')
  @HttpCode(200)
  revokeSessions(@CurrentPrincipal() actor: Principal, @Param('userId') userId: string): Promise<{ revoked: number }> {
    return this.users.revokeSessions(actor, userId);
  }
}
