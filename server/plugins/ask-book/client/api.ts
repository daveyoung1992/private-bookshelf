import type { PluginApi } from '@/services/privateBookshelf/apiReaderPlugins';

export const QUESTION_LIMIT = 2000;
export const SELECTION_LIMIT = 4000;
export type ChatTurn = { question: string; answer: string };

export function createAskBookApi(api: PluginApi) {
  return {
    async history(signal: AbortSignal) {
      const { turns } = await api.json<{ turns: ChatTurn[] }>('GET chat', { signal });
      if (!Array.isArray(turns) || !turns.every(turn =>
        typeof turn?.question === 'string' && typeof turn.answer === 'string')) {
        throw new Error('Invalid chat history');
      }
      return turns;
    },
    async ask(question: string, selection: string | undefined, signal: AbortSignal, onDelta: (text: string) => void) {
      signal.throwIfAborted();
      if (!question.trim() || question.length > QUESTION_LIMIT || (selection?.length ?? 0) > SELECTION_LIMIT) {
        throw new Error('Invalid question or selection');
      }
      let complete = false;
      await api.stream('POST chat', event => {
        if (!event || typeof event !== 'object' || Object.keys(event).length !== 1) throw new Error('Invalid chat event');
        if ('done' in event && event.done === true) {
          complete = true;
          return false;
        }
        if (!('delta' in event) || typeof event.delta !== 'string') throw new Error('Chat interrupted');
        onDelta(event.delta);
        return;
      }, { signal, body: { question, selection } });
      if (!complete) throw new Error('Incomplete chat response');
    },
  };
}
