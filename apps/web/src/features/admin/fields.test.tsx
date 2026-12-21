import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { focusFirstInvalid } from '@/lib/focus-invalid';
import { PickField } from './parts';

const OPTIONS = [
  { value: 'a', label: 'First' },
  { value: 'b', label: 'Second' },
];

describe('PickField', () => {
  it('ties its error to the control that opens the list', () => {
    const markup = renderToStaticMarkup(<PickField error="Choose one that is allowed above." label="Starts with" onChange={() => undefined} options={OPTIONS} value="a" />);
    const note = /<p[^>]*id="([^"]+)"[^>]*role="alert"[^>]*>Choose one that is allowed above\.<\/p>/.exec(markup);
    expect(note).not.toBeNull();
    const trigger = /<button[^>]*>/.exec(markup)?.[0] ?? '';
    expect(trigger).toContain('role="combobox"');
    expect(trigger).toContain('aria-invalid="true"');
    expect(trigger).toContain(`aria-describedby="${note?.[1] ?? 'missing'}"`);
  });

  it('is not marked and describes nothing without an error', () => {
    const markup = renderToStaticMarkup(<PickField label="Starts with" onChange={() => undefined} options={OPTIONS} value="a" />);
    expect(markup).toContain('aria-invalid="false"');
    expect(markup).not.toContain('aria-describedby');
    expect(markup).not.toContain('role="alert"');
  });
});

describe('focusFirstInvalid', () => {
  const control = () => {
    const state = { focused: 0 };
    return { state, focus: () => void (state.focused += 1), matches: () => false, querySelector: () => null };
  };

  it('focuses the first marked control and asks only for ones that can take focus', () => {
    const field = control();
    const asked: string[] = [];
    const form = {
      querySelector: (selectors: string) => {
        asked.push(selectors);
        return field;
      },
    };
    expect(focusFirstInvalid(form)).toBe(true);
    expect(field.state.focused).toBe(1);
    expect(asked).toEqual(['[aria-invalid="true"]:not(:disabled), [data-invalid="true"]']);
  });

  it('focuses the first usable control of a marked group', () => {
    const inner = control();
    const asked: string[] = [];
    const group = {
      focus: () => {
        throw new Error('a group cannot take focus');
      },
      matches: (selectors: string) => selectors === '[data-invalid="true"]',
      querySelector: (selectors: string) => {
        asked.push(selectors);
        return inner;
      },
    };
    expect(focusFirstInvalid({ querySelector: () => group })).toBe(true);
    expect(inner.state.focused).toBe(1);
    expect(asked[0]).toContain('input:not(:disabled)');
  });

  it('does nothing when no field is marked, when a marked group has no usable control, or without a form', () => {
    expect(focusFirstInvalid({ querySelector: () => null })).toBe(false);
    expect(focusFirstInvalid({ querySelector: () => ({ matches: () => true, querySelector: () => null }) })).toBe(false);
    expect(focusFirstInvalid(null)).toBe(false);
  });
});
