import { loadSession } from './session';

// Only an explicit choice in this login takes precedence over a saved book theme.
const themeLoginKey = 'private-bookshelf:theme-login';
export function markThemeChoice() {
  const session = loadSession();
  if (!session) return;
  try { localStorage.setItem(themeLoginKey, session.loginId); } catch { /* Keep the live selection. */ }
}

export function hasThemeChoice() {
  const session = loadSession();
  try { return !!session && localStorage.getItem(themeLoginKey) === session.loginId; } catch { return false; }
}
