/**
 * SSML generation for the Azure speech REST endpoint.
 *
 * Rewritten from the idea in TTS core `source/src/lib/tts/buildSsml.ts` (ISC):
 * upstream used `xastscript` + `xast-util-to-xml`; this PoC uses a small
 * escaping helper so the server stays dependency-free. Only the functional
 * shape (speak/voice/prosody) is retained; see NOTICE.md.
 */

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;",
  })[char] as string);
}

export type Prosody = {
  voiceName: string;
  language?: string;
  rate?: string;
  pitch?: string;
  volume?: string;
};

export type SpeechPart = { text: string; ipa?: string; alias?: string };

export function renderSsmlParts(parts: readonly SpeechPart[], escapeText = escapeXml): string {
  return parts.map(({ text, ipa, alias }) => {
    const body = escapeText(text);
    if (ipa !== undefined) return `<phoneme alphabet="ipa" ph="${escapeXml(ipa)}">${body}</phoneme>`;
    if (alias !== undefined) return `<sub alias="${escapeXml(alias)}">${body}</sub>`;
    return body;
  }).join('');
}

export function buildSsml(text: string | readonly SpeechPart[], options: Prosody): string {
  const { voiceName, language = "zh-CN", rate, pitch, volume } = options;
  let inner = renderSsmlParts(typeof text === 'string' ? [{ text }] : text);
  const attrs = [rate && `rate="${escapeXml(rate)}"`, pitch && `pitch="${escapeXml(pitch)}"`, volume && `volume="${escapeXml(volume)}"`]
    .filter(Boolean)
    .join(" ");
  if (attrs) inner = `<prosody ${attrs}>${inner}</prosody>`;
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${escapeXml(language)}">` +
    `<voice name="${escapeXml(voiceName)}">${inner}</voice></speak>`;
}

/** Map the protocol's numeric rate to an SSML rate value. */
export function rateToSsml(rate: number): string {
  const bounded = Math.min(2, Math.max(0.5, rate));
  const percent = Math.round((bounded - 1) * 100);
  return percent === 0 ? "default" : `${percent >= 0 ? "+" : ""}${percent}%`;
}
