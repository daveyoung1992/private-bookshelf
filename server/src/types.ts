/** Shared domain types. Internal fields are never serialized into API responses. */

export type Role = "admin" | "member";
export type Policy = "all" | "age" | "allowlist";
export type AccessScope = "all" | "selected";
export type Gender = "male" | "female" | "neutral" | "unknown";

export type User = {
  id: string;
  username: string;
  passwordHash: string;
  displayName: string;
  role: Role;
  disabled: boolean;
  policy: Policy;
  accessScope?: AccessScope;
  ageLimit: number | null;
  includeUnknown: boolean;
  allowedBookIds: string[];
  allowedGroupIds?: string[];
  createdAt: string;
};

/** The only user shape allowed to leave the server. */
export type PublicUser = {
  id: string;
  username: string;
  display_name: string;
  role: Role;
  policy: Policy;
  access_scope: AccessScope;
  age_limit: number | null;
  include_unknown: boolean;
};

export type Book = {
  id: string;
  title: string;
  author: string;
  summary: string;
  language: string;
  tags: string[];
  ageMin: number | null;
  categoryId?: string | null;
  categoryName?: string | null;
  groupIds?: string[];
  coverRef: string | null;
  chapterRule: string | null;
  sourceType: "local" | "imported";
  contentHash: string;
  contentVersion?: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

export type Chapter = {
  id: string;
  bookId: string;
  ordinal: number;
  title: string;
  contentRef: string;
  contentHash: string;
  wordCount: number;
  text: string;
};

/** Sanitized voice catalog entry — no endpoint, key, model path or token. */
export type Voice = {
  id: string;
  label: string;
  language: string;
  gender: Gender;
  provider: string;
  formats: string[];
  enabled: boolean;
};

/** Internal-only provider voice record; `providerVoiceId` never leaves the server. */
export type ProviderVoice = Voice & {
  providerVoiceId: string;
};

export type AnalysisStatus = "queued" | "running" | "ready" | "failed" | "none";

export type CastBinding = {
  characterId: string;
  voiceId: string;
  rate: number;
};

export type UsageRow = {
  userId: string;
  username: string;
  provider: string;
  month: string;
  chars: number;
  requests: number;
};

export type HttpErrorShape = { error: string; message: string };
