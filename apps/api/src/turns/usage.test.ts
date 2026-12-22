import type { LanguageModelUsage } from 'ai';
import { describe, expect, it } from 'vitest';
import { addUsage, reportedForTurn } from './harness-agent-runner.js';

/** The same request as each adapter passes it on: 1003 uncached input tokens, 301 read from the cache, 211 written to it. */
const passedOn = (inputTokens: number, noCacheTokens: number | undefined): LanguageModelUsage => ({
  inputTokens,
  outputTokens: 57,
  totalTokens: undefined,
  inputTokenDetails: { noCacheTokens, cacheReadTokens: 301, cacheWriteTokens: 211 },
  outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
});
const COUNTED = { inputTokens: 1003, outputTokens: 57, cacheReadTokens: 301, cacheWriteTokens: 211 };

describe('the token count of a turn', () => {
  it('holds uncached input apart from cached, however the adapter states it', () => {
    expect(addUsage('claude-code', undefined, passedOn(1515, 1003))).toEqual(COUNTED);
    expect(addUsage('codex', undefined, passedOn(1515, undefined))).toEqual(COUNTED);
    // OpenCode's adapter takes the cache reads out of a figure that never had them in.
    expect(addUsage('opencode', undefined, passedOn(1003, 702))).toEqual(COUNTED);
  });

  it('adds up over the parts of a turn that asked the user something', () => {
    const first = addUsage('opencode', undefined, passedOn(1003, 702));
    expect(addUsage('opencode', first, passedOn(1003, 702))).toEqual({ inputTokens: 2006, outputTokens: 114, cacheReadTokens: 602, cacheWriteTokens: 422 });
  });
});

describe('the cost an agent states', () => {
  it('is a running total, of which a turn is given its own part', () => {
    expect(reportedForTurn(0.003134, undefined)).toBe(3134);
    expect(reportedForTurn(0.006267, 0.003134)).toBe(3133);
  });

  it('is taken whole when the process started again, and stays absent when nothing was stated', () => {
    expect(reportedForTurn(0.002, 0.006267)).toBe(2000);
    expect(reportedForTurn(undefined, 0.006267)).toBeUndefined();
  });
});
