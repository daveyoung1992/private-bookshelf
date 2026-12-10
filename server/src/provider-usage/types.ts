import type { TtsQuotaFile } from '../tts/tts-quota.ts';

export type UsageWindow = NonNullable<TtsQuotaFile['windows']>[number] & { label?: string };
export type UsagePeriod = UsageWindow['period'];
export type UsageBalance = NonNullable<TtsQuotaFile['balance']>;
export type UsageMetric = { id: string; label: string; value: string | number; unit?: string; period?: UsagePeriod; currency?: string };
export type ProviderUsageReading = {
  as_of?: string;
  status?: 'known' | 'partial';
  windows?: UsageWindow[];
  balance?: UsageBalance;
  metrics?: UsageMetric[];
  /** Only adapter-verified quotas can influence routing. Display fields never do. */
  routing?: { windows?: UsageWindow[]; balance?: UsageBalance };
};
export type UsageSource = 'fish' | 'speechify' | 'azure_monitor' | 'balance_url' | 'gateway' | 'none';
export type ProviderUsageSnapshot = {
  status: 'known' | 'partial' | 'stale' | 'unavailable' | 'not_configured' | 'unsupported';
  source: UsageSource;
  as_of: string | null;
  checked_at: string | null;
  next_check_at: string | null;
  windows: UsageWindow[];
  balance: UsageBalance | null;
  metrics: UsageMetric[];
  error: string | null;
};
