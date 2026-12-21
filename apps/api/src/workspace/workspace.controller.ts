import { Controller, Delete, Get, Headers, HttpCode, Inject, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { CurrentPrincipal, type Principal, PrincipalGuard } from '../auth/principal.js';
import { ApiError, parseInput } from '../common/api-error.js';
import { type Attachment, AttachmentsService } from './attachments.service.js';
import { type SandboxView, type WorkspaceFile, type WorkspaceListing, WorkspaceService } from './workspace.service.js';

const pathSchema = z.object({ path: z.string().max(1024).default('') });
const idSchema = z.uuid();

/** Media types a browser may display from this origin. Everything else is a download. */
const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

@Controller('chats/:chatId')
@UseGuards(PrincipalGuard)
export class WorkspaceController {
  constructor(
    @Inject(WorkspaceService) private readonly workspace: WorkspaceService,
    @Inject(AttachmentsService) private readonly attachments: AttachmentsService,
  ) {}

  @Get('sandbox')
  sandbox(@CurrentPrincipal() principal: Principal, @Param('chatId') chatId: string): Promise<SandboxView> {
    return this.workspace.sandbox(principal, chatId);
  }

  /** Gives up the saved copy of a stopped chat's files. The owner's explicit choice, when it cannot be restored. */
  @Delete('sandbox/saved')
  discardSaved(@CurrentPrincipal() principal: Principal, @Param('chatId') chatId: string): Promise<SandboxView> {
    return this.workspace.discardSaved(principal, chatId);
  }

  /** One directory of the workspace. The browser asks for deeper levels as they are opened. */
  @Get('files')
  list(
    @CurrentPrincipal() principal: Principal,
    @Param('chatId') chatId: string,
    @Query() query: unknown,
  ): Promise<WorkspaceListing> {
    return this.workspace.list(principal, chatId, parseInput(pathSchema, query).path);
  }

  /** A file's content as data inside JSON. It is never served as a document of this origin. */
  @Get('files/content')
  read(
    @CurrentPrincipal() principal: Principal,
    @Param('chatId') chatId: string,
    @Query() query: unknown,
  ): Promise<WorkspaceFile> {
    return this.workspace.read(principal, chatId, parseInput(pathSchema, query).path);
  }

  /** The request body is the file itself; its name travels in a header. */
  @Post('attachments')
  upload(
    @CurrentPrincipal() principal: Principal,
    @Param('chatId') chatId: string,
    @Headers('x-file-name') encodedName: string | undefined,
    @Headers('content-type') mediaType: string | undefined,
    @Req() request: Request,
  ): Promise<Attachment> {
    const body: unknown = request.body;
    if (!Buffer.isBuffer(body)) throw new ApiError(400, 'empty_attachment', 'The file is empty.');
    let name = 'file';
    try {
      name = decodeURIComponent(encodedName ?? 'file');
    } catch {
      // A name that is not valid percent-encoding is replaced, not rejected.
    }
    return this.attachments.store(principal, chatId, { name, mediaType: mediaType ?? '', data: body });
  }

  @Get('attachments/:attachmentId')
  async download(
    @CurrentPrincipal() principal: Principal,
    @Param('chatId') chatId: string,
    @Param('attachmentId') attachmentId: string,
    @Res() response: Response,
  ): Promise<void> {
    const file = await this.attachments.read(principal, chatId, parseInput(idSchema, attachmentId));
    const inline = INLINE_TYPES.has(file.mediaType);
    response
      .status(200)
      .set({
        'content-type': inline ? file.mediaType : 'application/octet-stream',
        'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${file.name}"`,
        'content-length': String(file.data.length),
        // The bytes came from a user. A browser must not guess a type or run anything in them.
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        'cache-control': 'private, max-age=3600',
      })
      .end(file.data);
  }

  @Delete('attachments/:attachmentId')
  @HttpCode(204)
  discard(
    @CurrentPrincipal() principal: Principal,
    @Param('chatId') chatId: string,
    @Param('attachmentId') attachmentId: string,
  ): Promise<void> {
    return this.attachments.discard(principal, chatId, parseInput(idSchema, attachmentId));
  }
}
