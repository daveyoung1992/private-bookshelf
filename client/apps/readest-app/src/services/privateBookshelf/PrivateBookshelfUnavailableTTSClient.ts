/**
 * Private-only failure stand-in — NEW CODE, not upstream.
 *
 * A private host must never chain into Edge / WebSpeech / native after its own
 * client is unavailable. TTSController installs this client when login,
 * initialization or the voice catalog fails, then aborts the start with the
 * same reason. Even if a caller ignores that rejection, every synthesis path
 * reports the reason instead of touching an external engine.
 */
import type { TTSClient, TTSCapabilities, TTSMessageEvent } from '../tts/TTSClient';
import type { TTSGranularity, TTSVoice, TTSVoicesGroup } from '../tts/types';

export class PrivateBookshelfTTSUnavailableError extends Error {
  readonly reason: string;

  constructor(reason: string, options?: { cause?: unknown }) {
    super(reason, options);
    this.name = 'PrivateBookshelfTTSUnavailableError';
    this.reason = reason;
  }
}

export class PrivateBookshelfUnavailableTTSClient implements TTSClient {
  readonly name = 'private-bookshelf-unavailable';
  initialized = false;

  constructor(readonly reason: string) {}

  async init(): Promise<boolean> {
    return false;
  }

  async shutdown(): Promise<void> {
    this.initialized = false;
  }

  async *speak(): AsyncGenerator<TTSMessageEvent> {
    yield { code: 'error', message: this.reason };
  }

  async pause(): Promise<boolean> {
    return false;
  }

  async resume(): Promise<boolean> {
    return false;
  }

  async stop(): Promise<void> {}

  setPrimaryLang(): void {}

  async setRate(): Promise<void> {}

  async setPitch(): Promise<void> {}

  async setVoice(): Promise<void> {}

  async getAllVoices(): Promise<TTSVoice[]> {
    return [];
  }

  async getVoices(): Promise<TTSVoicesGroup[]> {
    return [];
  }

  getGranularities(): TTSGranularity[] {
    return ['sentence'];
  }

  getCapabilities(): TTSCapabilities {
    return {
      wordBoundaries: false,
      mediaClock: false,
      gapControl: false,
      liveRateChange: false,
      textHighlight: true,
    };
  }

  getVoiceId(): string {
    return '';
  }

  getSpeakingLang(): string {
    return 'zh-CN';
  }
}
