import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';

/** What the search needs from an element, so it can be tested without a browser. */
export interface FocusScope {
  querySelector: (selectors: string) => unknown;
}

interface Focusable {
  focus: () => void;
}

/**
 * A control marked invalid that can take focus, or a group marked `data-invalid` (a fieldset
 * whose error belongs to all of its controls), whichever comes first in the form.
 */
const INVALID = '[aria-invalid="true"]:not(:disabled), [data-invalid="true"]';
const CONTROL = 'input:not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled)';

const isScope = (value: unknown): value is FocusScope & Partial<Focusable> & { matches?: (selectors: string) => boolean } =>
  typeof value === 'object' && value !== null && 'querySelector' in value;

/** Moves focus to the first marked field inside `scope`. Returns whether one was found. */
export function focusFirstInvalid(scope: FocusScope | null): boolean {
  const marked = scope?.querySelector(INVALID);
  if (!isScope(marked)) return false;
  // A marked group is not focusable itself: its first usable control is.
  const target = marked.matches?.('[data-invalid="true"]') === true ? marked.querySelector(CONTROL) : marked;
  if (typeof target !== 'object' || target === null || !('focus' in target) || typeof target.focus !== 'function') return false;
  (target as Focusable).focus();
  return true;
}

/**
 * For a form that validates on submit. Put `formRef` on the form and call `focusInvalid()` when
 * a submit is refused: focus moves to the first marked field once the marks are on the page.
 */
export function useFocusInvalid(): { formRef: RefObject<HTMLFormElement | null>; focusInvalid: () => void } {
  const formRef = useRef<HTMLFormElement | null>(null);
  // Counted, so a second refusal with the same problems moves focus again.
  const [refusals, setRefusals] = useState(0);
  useEffect(() => {
    if (refusals > 0) focusFirstInvalid(formRef.current);
  }, [refusals]);
  const focusInvalid = useCallback(() => {
    setRefusals((count) => count + 1);
  }, []);
  return { formRef, focusInvalid };
}
