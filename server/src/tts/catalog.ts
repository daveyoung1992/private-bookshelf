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

export function publicVoices(
  voices: ProviderVoice[],
  filters: { lang?: string; gender?: string; provider?: string } = {},
): Voice[] {
  return voices
    .filter((voice) => voice.enabled)
    .filter((voice) => !filters.lang || voice.language.toLowerCase().startsWith(filters.lang.toLowerCase()))
    .filter((voice) => !filters.gender || voice.gender === filters.gender)
    .filter((voice) => !filters.provider || voice.provider === filters.provider)
    .map(publicVoice);
}
