import type { AiMessage } from '../analysis/ai-provider.ts';
export { HttpError } from '../routes/io.ts';
export type { AiMessage };

export type RecordData = Record<string, unknown>;
export interface PluginStorage {
  recent(limit: number): RecordData[];
  append(value: RecordData): void;
}

/** Capabilities belong to a single invocation, including its book, user and method. */
export interface BookSdk {
  readonly title: string;
  readonly signal: AbortSignal;
  readonly storage?: PluginStorage;
  readonly text?: () => AsyncIterable<string>;
  readonly ai?: (messages: AiMessage[], onDelta: (delta: string) => Promise<void>) => Promise<void>;
  readonly emit: (event: RecordData) => Promise<void>;
}

export type PluginRoutes = Record<string, (sdk: BookSdk, body: RecordData) => object | Promise<object>>;
export type LegacyRecords = { table: string; fields: string[] };
export type PluginModule = { default: PluginRoutes; legacyRecords?: LegacyRecords };
