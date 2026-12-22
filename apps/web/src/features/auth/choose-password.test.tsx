import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChoosePasswordPage } from './ChoosePasswordPage';

describe('the page a handed-out password leads to', () => {
  const html = renderToStaticMarkup(
    <ChoosePasswordPage
      onChanged={() => undefined}
      onSignedOut={() => undefined}
      principal={{ userId: 'u1', role: 'user', email: 'nora@example.test', mustChangePassword: true }}
    />,
  );

  it('says why, and offers the change and signing out and nothing else', () => {
    expect(html).toContain('An administrator knows the password you were given.');
    expect(html).toContain('nora@example.test');
    expect([...html.matchAll(/<button[^>]*>([^<]*)</g)].map((match) => match[1])).toEqual(['Sign out', 'Change password']);
    expect(html).not.toContain('<a ');
  });

  it('labels each of its three fields, none of which shows what is typed', () => {
    const inputs = [...html.matchAll(/<input[^>]*>/g)].map((match) => match[0]);
    expect(inputs).toHaveLength(3);
    for (const input of inputs) {
      expect(input).toContain('type="password"');
      expect(html).toContain(`for="${/ id="([^"]+)"/.exec(input)?.[1] ?? 'missing'}"`);
    }
  });
});
