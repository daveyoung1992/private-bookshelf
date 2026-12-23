import { playbackHost } from './playbackNavigation';

// Reader iframes and the shelf share one top-level document. Never persist role preferences.
type Host = Window & { pbsTemporaryCast?: { login: string; books: Map<string, Map<string, string>> } };

export function temporaryVoices(login?: string | null, book?: string): ReadonlyMap<string, string> {
  if (!login || !book || typeof window === 'undefined') return new Map();
  const state = (playbackHost() as Host).pbsTemporaryCast;
  return (state?.login === login && state.books.get(book)) || new Map();
}

export function setTemporaryVoice(login: string, book: string, character: string, voice?: string) {
  const host = playbackHost() as Host;
  if (host.pbsTemporaryCast?.login !== login) host.pbsTemporaryCast = { login, books: new Map() };
  // Copy on change so an ongoing playback (including its lookahead) keeps its original snapshot.
  const choices = new Map(temporaryVoices(login, book));
  if (voice) choices.set(character, voice);
  else choices.delete(character);
  if (choices.size) host.pbsTemporaryCast.books.set(book, choices);
  else host.pbsTemporaryCast.books.delete(book);
}
