import type { AudioStorage } from './types';

export type AudioWatermarks = { high_watermark: number; low_watermark: number };
export type AudioStorageCandidate = AudioStorage['candidates'][number] & { recording_id: string };
export type AudioStorageDetails = {
  policy: AudioWatermarks;
  selection_limit: number;
  candidates: AudioStorageCandidate[];
};
export type AudioSelectionPreview = { preview_id: string; expires_at: number; reclaimable_bytes: number };
