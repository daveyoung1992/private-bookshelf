import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_FORMAT } from './formats.ts';
import type { SharedAudioChapter, SharedAudioKey } from './shared-audio.ts';

export const SHARED_AUDIO_RATE = 1;

type VersionedChapter = Required<Pick<SharedAudioChapter, 'plan_revision_id' | 'manifest_id' | 'format'>>;

export function isVersionedChapter(chapter: SharedAudioChapter): chapter is SharedAudioChapter & VersionedChapter {
  return typeof chapter.plan_revision_id === 'string' && chapter.plan_revision_id.length > 0 &&
    typeof chapter.manifest_id === 'string' && chapter.manifest_id.length > 0 &&
    typeof chapter.format === 'string' && chapter.format.length > 0;
}

export function chapterId(chapter: SharedAudioChapter): string {
  const { book_id, content_version, cast_revision_id, chapter_ordinal, plan_revision_id, manifest_id, format } = chapter;
  if (!book_id || !cast_revision_id || !Number.isSafeInteger(content_version) || content_version < 1 ||
      !Number.isSafeInteger(chapter_ordinal) || chapter_ordinal < 1) {
    throw new TypeError('invalid shared audio chapter');
  }
  const legacy = [book_id, content_version, cast_revision_id, chapter_ordinal];
  if (isVersionedChapter(chapter)) return JSON.stringify(['rp2', ...legacy, plan_revision_id, manifest_id, format]);
  if (plan_revision_id !== undefined || manifest_id !== undefined || format !== undefined) {
    throw new TypeError('incomplete shared audio manifest identity');
  }
  return JSON.stringify(legacy);
}

export function segmentId(key: SharedAudioKey, legacyReplacement?: string): string {
  if ((key.source !== 'text' && key.source !== 'heading') || !Number.isSafeInteger(key.start) || key.start < 0 ||
      !Number.isSafeInteger(key.end) || key.end <= key.start || (key.rate !== undefined && key.rate !== SHARED_AUDIO_RATE)) {
    throw new TypeError('invalid shared audio range');
  }
  const id = JSON.stringify([chapterId(key), key.source, key.start, key.end, SHARED_AUDIO_RATE]);
  return legacyReplacement === undefined ? id : JSON.stringify([legacyReplacement, id]);
}

export function audioTableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
}

/** SQL expression for the physical key of a current chapter, with pre-migration legacy fallback. */
export function activeAudioChapterId(db: DatabaseSync, book: string, version: string, revision: string, ordinal: string): string {
  const legacy = `json_array(${book}, CAST(${version} AS INTEGER), ${revision}, CAST(${ordinal} AS INTEGER))`;
  if (!audioTableExists(db, 'tts_audio_manifests')) return legacy;
  const content = audioTableExists(db, 'books') ? `AND EXISTS (SELECT 1 FROM books b WHERE b.id = m.book_id
    AND b.content_version = m.content_version AND b.content_hash = m.content_hash)` : '';
  return `COALESCE((SELECT m.storage_chapter_id FROM tts_audio_manifests m
    WHERE m.book_id = ${book} AND m.content_version = ${version} AND m.cast_revision_id = ${revision}
      AND m.chapter_ordinal = ${ordinal} AND m.format = '${DEFAULT_FORMAT}' AND m.state = 'active' ${content}),
    CASE WHEN NOT EXISTS (SELECT 1 FROM tts_audio_manifests m WHERE m.storage_chapter_id = ${legacy}) THEN ${legacy} END)`;
}
