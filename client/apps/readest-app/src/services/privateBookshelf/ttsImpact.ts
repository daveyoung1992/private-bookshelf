import type { TtsVisibility, TtsVoiceGroupDraft } from './types';

export type AdminTtsImpactInput =
  | { kind: 'account'; id: string; enabled: boolean }
  | { kind: 'voice'; id: string; visibility: TtsVisibility }
  | { kind: 'group'; id: string; delete: true }
  | ({ kind: 'group'; id: string } & Partial<Pick<TtsVoiceGroupDraft,
    'enabled' | 'listed' | 'routing' | 'members' | 'manual_voice_id' | 'same_voice'>>);

export type AdminTtsImpactEffect = 'unavailable' | 'already_unavailable' | 'routing_changed' | 'routing_unchanged';

export type AdminTtsImpact = {
  reader_targets_hidden: number;
  group_count: number;
  groups: { id: string; label: string; effect: AdminTtsImpactEffect; candidates_before: number; candidates_after: number;
    reader_visible_before: boolean; reader_visible_after: boolean }[];
  book_count: number;
  binding_counts: { published: number; draft: number };
  bindings: { book_id: string; book_title: string; state: 'published' | 'draft'; voice_id: string; character_id: string | null;
    character_name: string | null; target_label: string; effect: AdminTtsImpactEffect }[];
};
