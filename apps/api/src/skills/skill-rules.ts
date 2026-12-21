/**
 * Deciding what a message is about from keywords an administrator maintains. Nothing here
 * asks a model: the same message and the same keywords always give the same answer.
 */

export interface KeywordCategory {
  id: string;
  label: string;
  keywords: ReadonlyArray<string>;
}

/** Only the characters a pattern gives meaning to: with the `u` flag, escaping any other is an error. */
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A keyword as a pattern: its words in order with any whitespace between them, and no letter,
 * digit or underscore directly before or after. `\b` is not used because it only knows ASCII.
 */
function pattern(keyword: string): RegExp | undefined {
  const words = keyword.trim().split(/\s+/u).filter((word) => word !== '');
  if (words.length === 0) return undefined;
  return new RegExp(`(?<![\\p{L}\\p{N}_])${words.map(escape).join('\\s+')}(?![\\p{L}\\p{N}_])`, 'iu');
}

/**
 * The ids of the categories whose keywords occur in the prompt as whole words, in the order
 * the categories were given. "ui" matches "a UI for this" and not "build" or "quick".
 */
export function matchCategories(prompt: string, categories: ReadonlyArray<KeywordCategory>): string[] {
  return categories
    .filter((category) => category.keywords.some((keyword) => pattern(keyword)?.test(prompt) === true))
    .map((category) => category.id);
}
