import type { ProviderVoice, Voice } from "../types.ts";

/**
 * Converts an internal provider voice record into the ONLY shape clients may
 * see: no `providerVoiceId`, no endpoint, no credential, no model path.
 */
export function publicVoice(voice: ProviderVoice): Voice {
  return {
    id: voice.id,
    label: voice.label,
    language: voice.language,
    gender: voice.gender,
    provider: voice.provider,
    formats: voice.formats,
    enabled: voice.enabled,
  };
}
