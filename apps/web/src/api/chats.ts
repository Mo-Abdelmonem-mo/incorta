import { api } from './client';
import type { AgentOption, Chat, OpenChat, ProfileOption, TurnUsage } from './types';

const chatPath = (chatId: string): string => `/chats/${encodeURIComponent(chatId)}`;

export const listAgents = (signal?: AbortSignal): Promise<AgentOption[]> =>
  api('/agents', { signal });

export const listProfiles = (signal?: AbortSignal): Promise<ProfileOption[]> =>
  api('/agents/profiles', { signal });

export const listChats = (signal?: AbortSignal): Promise<Chat[]> => api('/chats', { signal });

/** The agent and model an administrator chose for new chats to start with, if any. */
export const getDefaultSelection = async (signal?: AbortSignal): Promise<{ agentId: string; modelId: string } | null> =>
  (await api<{ primary: { agentId: string; modelId: string } | null }>('/agents/default', { signal })).primary;

export const createChat = (input: { title: string; agentId: string; modelId: string; profileId?: string | null }): Promise<Chat> =>
  api('/chats', { method: 'POST', json: input });

export const openChat = (chatId: string, signal?: AbortSignal): Promise<OpenChat> =>
  api(chatPath(chatId), { signal });

export const renameChat = (chatId: string, title: string): Promise<Chat> =>
  api(chatPath(chatId), { method: 'PATCH', json: { title } });

/** Changes the agent and model the chat's next turn runs with. Refused while a turn is running. */
export const switchChatAgent = (chatId: string, selection: { agentId: string; modelId: string }): Promise<Chat> =>
  api(chatPath(chatId), { method: 'PATCH', json: { agentId: selection.agentId, modelId: selection.modelId } });

export const deleteChat = (chatId: string): Promise<void> => api(chatPath(chatId), { method: 'DELETE' });

/** Stops the turn on the server. Resolves once what the turn produced has been saved. */
export const stopTurn = (chatId: string, turnId: string): Promise<void> =>
  api(`${chatPath(chatId)}/turns/${encodeURIComponent(turnId)}/stop`, { method: 'POST' });

/** Answers the question a turn is waiting on. The turn's own stream then continues. */
export const answerTurn = (chatId: string, turnId: string, toolCallId: string, output: unknown): Promise<void> =>
  api(`${chatPath(chatId)}/turns/${encodeURIComponent(turnId)}/answer`, { method: 'POST', json: { toolCallId, output } });

/** What each turn of the chat used and how long it took, oldest first. */
export const listTurns = (chatId: string, signal?: AbortSignal): Promise<TurnUsage[]> =>
  api(`${chatPath(chatId)}/turns`, { signal });

export const turnsUrl = (chatId: string): string => `/api${chatPath(chatId)}/turns`;
export const streamUrl = (chatId: string): string => `/api${chatPath(chatId)}/stream`;
