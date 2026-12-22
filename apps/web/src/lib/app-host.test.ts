import { expect, it, vi } from 'vitest';
import { moveToLocalhost } from './app-host';

const open = (href: string) => {
  const replace = vi.fn();
  return { moved: moveToLocalhost({ href, hostname: new URL(href).hostname, replace }), replace };
};

it('moves from a loopback address to localhost and keeps port, path and query', () => {
  for (const host of ['127.0.0.1', '127.8.0.1', '[::1]']) {
    const { moved, replace } = open(`http://${host}:5173/chats/1?x=2#y`);
    expect(moved).toBe(true);
    expect(replace).toHaveBeenCalledExactlyOnceWith('http://localhost:5173/chats/1?x=2#y');
  }
});

it('stays on localhost and on the name a hosted app is served under', () => {
  for (const href of ['http://localhost:5173/', 'https://workspace.example.com/chats/1', 'https://127.0.0.1.example.com/']) {
    const { moved, replace } = open(href);
    expect(moved).toBe(false);
    expect(replace).not.toHaveBeenCalled();
  }
});
