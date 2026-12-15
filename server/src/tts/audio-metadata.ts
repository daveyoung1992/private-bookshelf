import type { BigIntStats } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { indexWav } from './virtual-wav.ts';

export const AUDIO_VALIDATION_VERSION = 2;

export type AudioMetadata = {
  status: 'ready' | 'unsupported' | 'corrupt';
  format?: string;
  sample_rate?: number;
  channels?: number;
  bits_per_sample?: number;
  data_offset?: number;
  data_length?: number;
  sample_count?: number;
};

export type AudioMetadataRow = {
  media_status: AudioMetadata['status'] | null;
  file_identity: string | null;
  validation_version: number | null;
  data_offset: number | null;
  data_length: number | null;
};

export function createAudioMetadataTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS shared_audio_media_metadata (
    hash TEXT PRIMARY KEY REFERENCES shared_audio_objects(hash) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('ready', 'unsupported', 'corrupt')),
    format TEXT, sample_rate INTEGER, channels INTEGER, bits_per_sample INTEGER,
    data_offset INTEGER, data_length INTEGER, sample_count INTEGER,
    file_identity TEXT NOT NULL, validation_version INTEGER NOT NULL, validated_at INTEGER NOT NULL
  )`);
}

export function saveAudioMetadata(db: DatabaseSync, hash: string, identity: string, metadata: AudioMetadata, now: number): void {
  db.prepare(`INSERT INTO shared_audio_media_metadata (hash, status, format, sample_rate, channels, bits_per_sample,
    data_offset, data_length, sample_count, file_identity, validation_version, validated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(hash) DO UPDATE SET status = excluded.status, format = excluded.format,
      sample_rate = excluded.sample_rate, channels = excluded.channels, bits_per_sample = excluded.bits_per_sample,
      data_offset = excluded.data_offset, data_length = excluded.data_length, sample_count = excluded.sample_count,
      file_identity = excluded.file_identity, validation_version = excluded.validation_version, validated_at = excluded.validated_at
    WHERE shared_audio_media_metadata.file_identity <> excluded.file_identity
      OR shared_audio_media_metadata.status <> excluded.status
      OR shared_audio_media_metadata.validation_version <> excluded.validation_version`)
    .run(hash, metadata.status, metadata.format ?? null, metadata.sample_rate ?? null, metadata.channels ?? null,
      metadata.bits_per_sample ?? null, metadata.data_offset ?? null, metadata.data_length ?? null,
      metadata.sample_count ?? null, identity, AUDIO_VALIDATION_VERSION, now);
}

export function audioFileIdentity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export function inspectAudio(bytes: Buffer): AudioMetadata {
  // Previous deployments stored other containers which can still serve individual clips.
  if (bytes.toString('latin1', 0, 4) !== 'RIFF') {
    const prefix = bytes.toString('utf8', 0, 64).trimStart();
    return { status: bytes.length === 0 || /^[<{\[]/u.test(prefix) ? 'corrupt' : 'unsupported' };
  }
  if (bytes.length >= 12 && bytes.toString('latin1', 8, 12) !== 'WAVE') return { status: 'unsupported' };
  try {
    const { offset, length } = indexWav(bytes);
    return {
      status: length === 0 ? 'corrupt' : 'ready', format: 'pcm', sample_rate: 24_000, channels: 1,
      bits_per_sample: 16, data_offset: offset, data_length: length, sample_count: length / 2,
    };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('unsupported WAV:')) return inspectOtherWav(bytes);
    return { status: 'corrupt' };
  }
}

/** Check other WAV layouts with their own sample alignment after indexWav rejects them. */
function inspectOtherWav(bytes: Buffer): AudioMetadata {
  const corrupt = { status: 'corrupt' } as const;
  let fmt: number | undefined;
  let data: { offset: number; length: number } | undefined;
  for (let position = 12; position < bytes.length;) {
    if (bytes.length - position < 8) return corrupt;
    const length = bytes.readUInt32LE(position + 4);
    const offset = position + 8;
    const next = offset + length + (length & 1);
    if (next > bytes.length) return corrupt;
    const id = bytes.toString('latin1', position, position + 4);
    if (id === 'fmt ') {
      if (fmt !== undefined || length < 16) return corrupt;
      fmt = offset;
    } else if (id === 'data') {
      if (data || length === 0) return corrupt;
      data = { offset, length };
    }
    position = next;
  }
  if (fmt === undefined || !data) return corrupt;
  const code = bytes.readUInt16LE(fmt);
  const channels = bytes.readUInt16LE(fmt + 2);
  const sample_rate = bytes.readUInt32LE(fmt + 4);
  const byteRate = bytes.readUInt32LE(fmt + 8);
  const align = bytes.readUInt16LE(fmt + 12);
  const bits_per_sample = bytes.readUInt16LE(fmt + 14);
  if (code === 1 && (!channels || !sample_rate || !bits_per_sample || align !== channels * Math.ceil(bits_per_sample / 8) ||
      byteRate !== sample_rate * align || data.length % align !== 0)) return corrupt;
  return {
    status: 'unsupported', format: code === 1 ? 'pcm' : `wave-${code}`, channels, sample_rate, bits_per_sample,
    data_offset: data.offset, data_length: data.length, ...(code === 1 && { sample_count: data.length / align }),
  };
}
