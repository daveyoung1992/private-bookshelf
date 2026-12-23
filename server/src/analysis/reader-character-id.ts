import { createHash } from 'node:crypto';

/** Progressive role IDs include a private job ID. Only use this public projection within the authorized book. */
export function readerCharacterId(bookId: string, characterId: string): string {
  return createHash('sha256').update(JSON.stringify([bookId, characterId])).digest('base64url');
}
