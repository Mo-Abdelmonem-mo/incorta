import { createContext, useContext, useState } from 'react';

/**
 * Radix returns focus to the button of a dialog's own `Trigger` when it closes. The dialogs here
 * are opened by state and have none, so without this the focus is lost to the page.
 */
export const OpenerContext = createContext<HTMLElement | null>(null);

/** What has the focus. For a menu item, which is gone once the dialog is open, the menu's button. */
function focusedOpener(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const focused = document.activeElement;
  const menuButton = focused?.closest('[role="menu"]')?.getAttribute('aria-labelledby');
  const opener = menuButton == null ? focused : document.getElementById(menuButton);
  return opener instanceof HTMLElement ? opener : null;
}

/** What opened a dialog: read in the render that opens it, before focus moves, and kept while it closes. */
export function useOpener(open = false): HTMLElement | null {
  const [seen, setSeen] = useState<{ open: boolean; opener: HTMLElement | null }>({ open: false, opener: null });
  if (open !== seen.open) setSeen({ open, opener: open ? focusedOpener() : seen.opener });
  return seen.opener;
}

/**
 * For the content's `onCloseAutoFocus`. Does nothing when the opener has left the page. By then the
 * dialog is gone, so a focus on anything but the page itself was put there on purpose: on the result
 * of what the dialog confirmed, for one. It stays.
 */
export function useReturnFocus(): (event: Event) => void {
  const opener = useContext(OpenerContext);
  return (event) => {
    const focused = document.activeElement;
    if (focused !== null && focused !== document.body && !(event.target instanceof Node && event.target.contains(focused))) {
      event.preventDefault();
      return;
    }
    if (opener?.isConnected !== true) return;
    event.preventDefault();
    opener.focus();
  };
}
