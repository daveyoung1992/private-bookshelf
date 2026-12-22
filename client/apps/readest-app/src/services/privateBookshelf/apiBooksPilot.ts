/**
 * OpenAPI-generated client pilot — NEW CODE, not upstream.
 *
 * Read-only trial of openapi-fetch against the generated contract types
 * (src/contract-types/generatedApiTypes.ts, from contract/openapi.yaml).
 * Scope is deliberately one endpoint, GET /api/books; every other call
 * keeps using ApiAuth.request directly.
 *
 * The pilot does not implement its own transport: the fetch handed to
 * openapi-fetch delegates to ApiAuth.request, so this endpoint keeps the
 * exact existing semantics — a bound-but-invalid session is rejected
 * locally with 401 and no request is sent, a 401 triggers one refresh
 * and replay, the replay keeps the bounded idempotent-GET retry, and
 * failures surface as the same ApiError existing callers see.
 */

import createClient from 'openapi-fetch';
import type { paths } from '@/contract-types/generatedApiTypes';
import type { AuthenticatedApi } from './apiAuth';
import { ApiError } from './apiTransport';
import type { Book } from './types';

export type BooksPilotApi = {
  books: (signal?: AbortSignal) => Promise<Book[]>;
};

export function createBooksPilotApi(auth: AuthenticatedApi): BooksPilotApi {
  // openapi-fetch builds a Request and expects a Response back. Route it
  // through ApiAuth.request (identity decode) instead of fetchImpl so the
  // session binding, local 401, refresh replay and bounded retry are the
  // shared implementation, not a second copy.
  // ApiAuth.request failures arrive as ApiError and propagate unchanged
  // through openapi-fetch, so books() rethrows the original error with
  // status, code and message intact. No shared error state: concurrent
  // calls each surface their own failure.
  const authFetch = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
    return auth.request<Response>(
      path,
      { method: request.method, headers: request.headers, signal: request.signal },
      true,
      false,
      {},
      async (response) => response,
    );
  };

  const client = createClient<paths>({ baseUrl: auth.host.baseUrl, fetch: authFetch });

  return {
    async books(signal?: AbortSignal): Promise<Book[]> {
      const { data, error, response } = await client.GET('/api/books', { signal });
      if (error || !data) {
        const body = error as { code?: unknown } | undefined;
        const code = typeof body?.code === 'string' ? body.code : undefined;
        throw new ApiError(response.status, `request failed: ${response.status}`, code);
      }
      return data.books;
    },
  };
}
