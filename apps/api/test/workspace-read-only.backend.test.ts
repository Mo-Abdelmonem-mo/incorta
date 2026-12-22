import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetTestData, startApi, type TestApi, testConfig, TestUser } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

interface ExpressLayer {
  route?: { path: string | string[]; methods: Record<string, boolean> };
}

/** Every route the running application answers, as `METHOD /path`, read from its own router. */
function registeredRoutes(api: TestApi): string[] {
  const express = api.app.getHttpAdapter().getInstance() as { router: { stack: ExpressLayer[] } };
  return express.router.stack
    .flatMap(({ route }) =>
      route === undefined ? [] : [route.path].flat().flatMap((path) => Object.keys(route.methods).map((method) => `${method.toUpperCase()} ${path}`)),
    )
    .sort();
}

/**
 * Workspace files are changed by the agent in its sandbox and by nobody else. The list of routes
 * comes from the running application, so a route added later is held to this as well.
 */
describe('the workspace is read-only over HTTP', () => {
  const config = testConfig();
  let api: TestApi;
  let user: TestUser;

  beforeAll(async () => {
    await resetTestData(config);
    api = await startApi(config, new ScriptedRunner());
    user = await TestUser.signIn(api.url);
  });

  afterAll(async () => {
    await api.close();
  });

  it('offers no route that writes, renames or deletes a workspace file', () => {
    const routes = registeredRoutes(api);
    // The list is the real one: it holds routes of several controllers.
    expect(routes).toEqual(expect.arrayContaining(['GET /api/health', 'POST /api/chats', 'POST /api/chats/:chatId/turns', 'GET /api/admin/overview']));

    expect(routes.filter((route) => /\/(files?|workspace)(\/|$)/i.test(route) && route.includes('/chats/'))).toEqual([
      'GET /api/chats/:chatId/files',
      'GET /api/chats/:chatId/files/content',
    ]);
    // Everything else that can change something about a chat, by name. None takes a workspace path:
    // an attachment is kept in the database, and `sandbox/saved` gives up the whole saved copy of a stopped chat.
    expect(routes.filter((route) => route.includes('/chats/:chatId') && !route.startsWith('GET '))).toEqual([
      'DELETE /api/chats/:chatId',
      'DELETE /api/chats/:chatId/attachments/:attachmentId',
      'DELETE /api/chats/:chatId/sandbox/saved',
      'PATCH /api/chats/:chatId',
      'POST /api/chats/:chatId/attachments',
      'POST /api/chats/:chatId/preview-session',
      'POST /api/chats/:chatId/turns',
      'POST /api/chats/:chatId/turns/:turnId/answer',
      'POST /api/chats/:chatId/turns/:turnId/stop',
    ]);
  });

  it("answers the owner's attempt to change a file as an unknown route", async () => {
    const { id } = await user.createChat();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const path of ['files', 'files/content']) {
        const response = await user.request(method, `/chats/${id}/${path}?path=index.html`, { path: 'index.html', content: 'changed' });
        expect([method, path, response.status]).toEqual([method, path, 404]);
        // The route is unknown, not the chat: that one is the user's own, and a missing chat has a code of its own.
        expect(await response.json()).toEqual({ code: 'not_found', message: 'There is nothing at this address.' });
      }
    }
  });
});
