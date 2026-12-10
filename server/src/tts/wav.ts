/** Minimal RIFF/WAV writer used by the mock provider. No external deps. */

export type WavOptions = {
  sampleRate: number;
  durationMs: number;
  frequencyHz: number;
  amplitude?: number;
};

export function buildSineWav(options: WavOptions): Buffer {
  const { sampleRate, durationMs, frequencyHz } = options;
  const amplitude = options.amplitude ?? 0.18;
  const frames = Math.max(1, Math.floor((sampleRate * durationMs) / 1000));
  const dataBytes = frames * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);           // PCM chunk size
  buffer.writeUInt16LE(1, 20);            // PCM
  buffer.writeUInt16LE(1, 22);            // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buffer.writeUInt16LE(2, 32);            // block align
  buffer.writeUInt16LE(16, 34);           // bits per sample
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataBytes, 40);
  // Short fade in/out so concatenated segments do not click.
  const fade = Math.min(Math.floor(frames / 10), Math.floor(sampleRate * 0.01));
  for (let i = 0; i < frames; i++) {
    const envelope = i < fade ? i / fade : i > frames - fade ? (frames - i) / fade : 1;
    const sample = Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate) * amplitude * envelope;
    buffer.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sample * 32767))), 44 + i * 2);
  }
  return buffer;
}
