import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AdminGuard, CurrentPrincipal, type Principal, PrincipalGuard } from '../auth/principal.js';
import { ApiError, parseInput } from '../common/api-error.js';
import {
  type SkillCategory,
  type SkillPreview,
  SkillsService,
  type SkillsView,
  type SkillVersionDetail,
  type SkillView,
} from './skills.service.js';

// These schemas check shapes only. What a package may contain is decided in one place, by
// `validatePackage`, so that every refusal carries its own code whichever way the package arrived.
const importSchema = z.object({
  skillMd: z.string(),
  files: z.array(z.object({ path: z.string(), content: z.string(), sha256: z.string().optional() })).default([]),
  note: z.string().trim().max(200).default(''),
});
const patchSchema = z.object({
  enabled: z.boolean().optional(),
  agents: z.array(z.string().max(64)).max(16).optional(),
  alwaysOn: z.boolean().optional(),
  categories: z.array(z.string().max(40)).max(20).optional(),
});
const activeSchema = z.object({ version: z.number().int().positive() });
const categoriesSchema = z.object({
  categories: z.array(z.object({ id: z.string(), label: z.string(), keywords: z.array(z.string()) })),
});
const resolveSchema = z.object({ agentId: z.string().max(64), prompt: z.string().max(8000) });
const fileQuery = z.object({ path: z.string().min(1).max(200) });

/** A version number from the address. Anything that is not one names a version that does not exist. */
function versionNumber(value: string): number {
  if (!/^[1-9]\d{0,8}$/.test(value)) throw new ApiError(404, 'skill_version_not_found', 'That version of the skill does not exist.');
  return Number(value);
}

/**
 * Skills in the control center. Both guards run on every route. Users never choose a skill and
 * have no route here: which skills a turn gets is decided by what an administrator set.
 */
@Controller('admin/skills')
@UseGuards(PrincipalGuard, AdminGuard)
export class SkillsController {
  constructor(@Inject(SkillsService) private readonly skills: SkillsService) {}

  @Get()
  list(): Promise<SkillsView> {
    return this.skills.list();
  }

  // The fixed paths come before `:name`, so none of them can be taken for a skill's name.
  @Post('import')
  importVersion(@CurrentPrincipal() actor: Principal, @Body() body: unknown): Promise<{ skill: SkillView; version: number }> {
    return this.skills.importVersion(actor, parseInput(importSchema, body));
  }

  @Put('categories')
  setCategories(@CurrentPrincipal() actor: Principal, @Body() body: unknown): Promise<SkillCategory[]> {
    return this.skills.setCategories(actor, parseInput(categoriesSchema, body).categories);
  }

  @Post('resolve')
  @HttpCode(200)
  resolve(@Body() body: unknown): Promise<SkillPreview> {
    return this.skills.preview(parseInput(resolveSchema, body));
  }

  @Put(':name')
  update(@CurrentPrincipal() actor: Principal, @Param('name') name: string, @Body() body: unknown): Promise<SkillView> {
    return this.skills.update(actor, name, parseInput(patchSchema, body));
  }

  @Put(':name/active')
  activate(@CurrentPrincipal() actor: Principal, @Param('name') name: string, @Body() body: unknown): Promise<SkillView> {
    return this.skills.activate(actor, name, parseInput(activeSchema, body).version);
  }

  @Get(':name/versions/:version')
  version(@Param('name') name: string, @Param('version') version: string): Promise<SkillVersionDetail> {
    return this.skills.version(name, versionNumber(version));
  }

  @Get(':name/versions/:version/file')
  versionFile(@Param('name') name: string, @Param('version') version: string, @Query() query: unknown): Promise<{ path: string; content: string }> {
    return this.skills.versionFile(name, versionNumber(version), parseInput(fileQuery, query).path);
  }
}
