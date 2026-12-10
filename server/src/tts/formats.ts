/**
 * Ported from TTS core `source/src/lib/tts/synthesis.ts` (ISC): the public
 * audio-format → content-type mapping. Trimmed to formats this PoC serves.
 * See NOTICE.md for the ISC notice and the retained/removed file list.
 */
export const FORMAT_CONTENT_TYPE = new Map<string, string>([
  ["riff-16khz-16bit-mono-pcm", "audio/x-wav"],
  ["riff-24khz-16bit-mono-pcm", "audio/x-wav"],
  ["riff-48khz-16bit-mono-pcm", "audio/x-wav"],
  ["audio-16khz-32kbitrate-mono-mp3", "audio/mpeg"],
  ["audio-16khz-64kbitrate-mono-mp3", "audio/mpeg"],
  ["audio-16khz-128kbitrate-mono-mp3", "audio/mpeg"],
  ["audio-24khz-48kbitrate-mono-mp3", "audio/mpeg"],
  ["audio-24khz-96kbitrate-mono-mp3", "audio/mpeg"],
  ["audio-24khz-160kbitrate-mono-mp3", "audio/mpeg"],
  ["audio-48khz-96kbitrate-mono-mp3", "audio/mpeg"],
  ["audio-48khz-192kbitrate-mono-mp3", "audio/mpeg"],
  ["webm-16khz-16bit-mono-opus", "audio/webm; codec=opus"],
  ["webm-24khz-16bit-mono-opus", "audio/webm; codec=opus"],
  ["ogg-16khz-16bit-mono-opus", "audio/ogg; codecs=opus; rate=16000"],
  ["ogg-24khz-16bit-mono-opus", "audio/ogg; codecs=opus; rate=24000"],
  ["ogg-48khz-16bit-mono-opus", "audio/ogg; codecs=opus; rate=48000"],
]);

export const DEFAULT_FORMAT = "riff-24khz-16bit-mono-pcm";
export const TTS_STREAM_FORMAT = 'raw-24khz-16bit-mono-pcm';
export const TTS_STREAM_CONTENT_TYPE = 'application/octet-stream';

export function contentTypeFor(format: string): string | null {
  return FORMAT_CONTENT_TYPE.get(format) ?? null;
}
