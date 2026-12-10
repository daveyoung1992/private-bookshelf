type Selection = { voiceId: string; sentenceStart: number };

const MAX_CHAPTER_SESSIONS = 512;
const MAX_ROLES_PER_CHAPTER = 256;
const IDLE_MS = 15 * 60_000;

/** Playback affinity is scoped to an authenticated reader device, chapter and cast revision. */
export class CastPlayback {
  readonly #sessions = new Map<string, { roles: Map<string, Selection>; touched: number }>();

  get(key: string, role: string): Selection | undefined {
    const session = this.#sessions.get(key);
    if (!session) return;
    if (Date.now() - session.touched > IDLE_MS) {
      this.#sessions.delete(key);
      return;
    }
    return session.roles.get(role);
  }

  put(key: string, role: string, selection: Selection): void {
    const now = Date.now();
    const existing = this.#sessions.get(key);
    const roles = existing && now - existing.touched <= IDLE_MS ? existing.roles : new Map<string, Selection>();
    this.#sessions.delete(key);
    this.#sessions.set(key, { roles, touched: now });
    roles.delete(role);
    roles.set(role, selection);
    if (roles.size > MAX_ROLES_PER_CHAPTER) roles.delete(roles.keys().next().value!);
    if (this.#sessions.size > MAX_CHAPTER_SESSIONS) this.#sessions.delete(this.#sessions.keys().next().value!);
  }
}
