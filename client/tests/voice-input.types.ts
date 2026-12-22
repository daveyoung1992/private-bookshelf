import type { operations } from '../apps/readest-app/src/contract-types/generatedApiTypes';

type Create = operations['postAdminTtsAccountsByAccountIdVoices']['requestBody']['content']['application/json'];
type Update = operations['putAdminTtsAccountsByAccountIdVoicesByVoiceIdConfig']['requestBody']['content']['application/json'];

type RequiredKeys<T> = { [K in keyof T]-?: {} extends Pick<T, K> ? never : K }[keyof T];
type Assert<T extends true> = T;
type RequiredOnCreate = 'id' | 'label' | 'language' | 'gender' | 'provider_voice_id';

export type CreateRequiresAllFields = Assert<RequiredOnCreate extends RequiredKeys<Create> ? true : false>;
export type CreateAllowsOmittingOptions = Assert<RequiredKeys<Create> extends RequiredOnCreate ? true : false>;
export type UpdateAllowsPartialChanges = Assert<RequiredKeys<Update> extends never ? true : false>;
export type UpdateExcludesId = Assert<'id' extends keyof Update ? false : true>;
