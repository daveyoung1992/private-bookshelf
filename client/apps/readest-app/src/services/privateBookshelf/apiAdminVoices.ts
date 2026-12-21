import type { AdminPreviewAudio } from './apiTransport';
import { readAdminPreviewAudio } from './apiTransport';
import type { Request } from './apiRequest';
import type {
  TtsAccount, TtsAccountConfig, TtsAccountConfigInput, TtsTag, TtsTagBindings, TtsTagBindingsInput, TtsTagTarget,
  TtsVisibility, TtsVoiceConfigInput, TtsVoiceCreate, TtsVoiceGroup, TtsVoiceGroupDraft, Voice,
} from './types';
import type { AdminTtsImpact, AdminTtsImpactInput } from './ttsImpact';

export function createAdminVoicesApi(request: Request) {
  return {
    async adminCreateTtsAccount(input: TtsAccountConfigInput & { id: string }): Promise<TtsAccountConfig> {
      return (await request<{ config: TtsAccountConfig }>('/api/admin/tts/accounts', {
        method: 'POST', body: JSON.stringify(input), redirect: 'error',
      })).config;
    },

    async adminTtsAccountConfig(id: string): Promise<TtsAccountConfig> {
      return (await request<{ config: TtsAccountConfig }>(`/api/admin/tts/accounts/${encodeURIComponent(id)}/config`)).config;
    },

    async adminSaveTtsAccountConfig(id: string, input: TtsAccountConfigInput): Promise<TtsAccountConfig> {
      const { provider: _provider, ...patch } = input;
      return (await request<{ config: TtsAccountConfig }>(`/api/admin/tts/accounts/${encodeURIComponent(id)}/config`, {
        method: 'PUT', body: JSON.stringify(patch), redirect: 'error',
      })).config;
    },

    async adminCreateTtsVoice(id: string, input: TtsVoiceCreate): Promise<Voice & { visibility: TtsVisibility }> {
      return (await request<{ voice: Voice & { visibility: TtsVisibility } }>(`/api/admin/tts/accounts/${encodeURIComponent(id)}/voices`, {
        method: 'POST', body: JSON.stringify(input),
      })).voice;
    },

    async adminSaveTtsVoiceConfig(id: string, voiceId: string, input: TtsVoiceConfigInput): Promise<Voice & { visibility: TtsVisibility }> {
      return (await request<{ voice: Voice & { visibility: TtsVisibility } }>(`/api/admin/tts/accounts/${encodeURIComponent(id)}/voices/${encodeURIComponent(voiceId)}/config`, {
        method: 'PUT', body: JSON.stringify(input),
      })).voice;
    },

    adminTtsAccounts(): Promise<{ managed: boolean; accounts: TtsAccount[] }> {
      return request('/api/admin/tts/accounts', { cache: 'no-store' });
    },

    async adminUpdateTtsAccount(id: string, input: { enabled: boolean }): Promise<TtsAccount> {
      return (await request<{ account: TtsAccount }>(`/api/admin/tts/accounts/${encodeURIComponent(id)}`, {
        method: 'PUT', body: JSON.stringify(input),
      })).account;
    },

    async adminSetTtsVoice(id: string, input: { visibility: TtsVisibility }): Promise<Voice & { visibility: TtsVisibility }> {
      return (await request<{ voice: Voice & { visibility: TtsVisibility } }>(`/api/admin/tts/voices/${encodeURIComponent(id)}`, {
        method: 'PUT', body: JSON.stringify(input),
      })).voice;
    },

    async adminVoiceGroups(): Promise<TtsVoiceGroup[]> {
      return (await request<{ groups: TtsVoiceGroup[] }>('/api/admin/tts/groups', { cache: 'no-store' })).groups;
    },

    async adminCreateVoiceGroup(input: TtsVoiceGroupDraft): Promise<TtsVoiceGroup> {
      return (await request<{ group: TtsVoiceGroup }>('/api/admin/tts/groups', {
        method: 'POST', body: JSON.stringify(input),
      })).group;
    },

    async adminUpdateVoiceGroup(id: string, input: TtsVoiceGroupDraft): Promise<TtsVoiceGroup> {
      return (await request<{ group: TtsVoiceGroup }>(`/api/admin/tts/groups/${encodeURIComponent(id)}`, {
        method: 'PUT', body: JSON.stringify(input),
      })).group;
    },

    async adminDeleteVoiceGroup(id: string): Promise<void> {
      await request(`/api/admin/tts/groups/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    adminVoiceTags({ kind, id, book_id, analysis_revision_id }: TtsTagTarget, signal?: AbortSignal): Promise<TtsTagBindings> {
      return request('/api/admin/tts/tags', { cache: 'no-store', signal, redirect: 'error' }, true, false,
        { kind, id, book_id, analysis_revision_id });
    },

    adminCreateVoiceTag(name: string, signal?: AbortSignal): Promise<TtsTag> {
      return request('/api/admin/tts/tags', {
        method: 'POST', body: JSON.stringify({ name }), signal, redirect: 'error',
      });
    },

    adminUpdateVoiceTag(id: string, required: boolean, signal?: AbortSignal): Promise<TtsTag> {
      return request('/api/admin/tts/tags', {
        method: 'PUT', body: JSON.stringify({ id, required }), signal, redirect: 'error',
      });
    },

    adminSaveVoiceTagBindings(input: TtsTagBindingsInput, signal?: AbortSignal): Promise<TtsTagBindings> {
      return request('/api/admin/tts/tags/bindings', {
        method: 'PUT', body: JSON.stringify(input), signal, redirect: 'error',
      });
    },

    adminTtsPreview(voiceId: string, signal?: AbortSignal): Promise<AdminPreviewAudio> {
      return request('/api/admin/tts/preview', {
        method: 'POST', body: JSON.stringify({ voice_id: voiceId }), signal, redirect: 'error',
      }, true, false, {}, readAdminPreviewAudio);
    },

    adminTtsImpact(input: AdminTtsImpactInput): Promise<AdminTtsImpact> {
      return request('/api/admin/tts/impact', { method: 'POST', body: JSON.stringify(input), redirect: 'error' });
    },
  };
}

export type AdminVoicesApi = ReturnType<typeof createAdminVoicesApi>;
