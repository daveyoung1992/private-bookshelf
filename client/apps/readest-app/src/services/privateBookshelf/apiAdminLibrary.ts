import type { Request } from './apiRequest';
import type {
  AccessPreview, AccessSettings, AdminBook, AdminBookContent, AdminUser, AuditFilters, AuditPage,
  BookCategory, BookDeletionInput, BookGroup, EpubImportPreview,
  TxtImportPreview,
} from './types';

export function createAdminLibraryApi(request: Request) {
  return {
    adminBookContent(id: string, signal?: AbortSignal): Promise<AdminBookContent> {
      return request(`/api/admin/books/${encodeURIComponent(id)}/content`, { signal, cache: 'no-store', redirect: 'error' });
    },

    adminCurrentBookFile(id: string, signal?: AbortSignal): Promise<Blob> {
      return request(`/api/admin/books/${encodeURIComponent(id)}/content/file`, {
        signal, cache: 'no-store', redirect: 'error',
      }, true, false, {}, (response) => response.blob());
    },

    async adminReviseEpubBook(id: string, signal?: AbortSignal): Promise<EpubImportPreview> {
      const result = await request<{ import: EpubImportPreview }>(`/api/admin/books/${encodeURIComponent(id)}/epub-revision`, {
        method: 'POST', signal, redirect: 'error',
      });
      return result.import;
    },

    async adminReviseBook(id: string, signal?: AbortSignal): Promise<TxtImportPreview> {
      const result = await request<{ import: TxtImportPreview }>(
        `/api/admin/books/${encodeURIComponent(id)}/txt-revision`, { method: 'POST', signal, redirect: 'error' },
      );
      return result.import;
    },

    adminAudit({ limit, ...filters }: AuditFilters = {}, signal?: AbortSignal): Promise<AuditPage> {
      return request('/api/admin/audit', { signal, cache: 'no-store', redirect: 'error' }, true, false, {
        ...filters, paged: '1', limit: limit === undefined ? undefined : String(limit),
      });
    },

    adminLibrary(query: Record<string, string | undefined>, signal?: AbortSignal) {
      return request<{ books: AdminBook[]; page: number; per_page: number; total: number }>(
        '/api/admin/books', { signal, cache: 'no-store' }, true, false, { ...query, page: query['page'] ?? '1' });
    },

    async adminBooks(): Promise<AdminBook[]> {
      return (await request<{ books: AdminBook[] }>('/api/admin/books')).books;
    },

    async adminCategories(): Promise<BookCategory[]> {
      return (await request<{ categories: BookCategory[] }>('/api/admin/categories')).categories;
    },

    async adminCreateCategory(input: { name: string }): Promise<BookCategory> {
      return (await request<{ category: BookCategory }>('/api/admin/categories', {
        method: 'POST', body: JSON.stringify(input),
      })).category;
    },

    async adminUpdateCategory(id: string, input: { name: string }): Promise<void> {
      await request(`/api/admin/categories/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(input) });
    },

    async adminDeleteCategory(id: string): Promise<void> {
      await request(`/api/admin/categories/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    async adminBookGroups(): Promise<BookGroup[]> {
      return (await request<{ groups: BookGroup[] }>('/api/admin/book-groups')).groups;
    },

    async adminCreateBookGroup(input: { name: string; book_ids: string[] }): Promise<BookGroup> {
      return (await request<{ group: BookGroup }>('/api/admin/book-groups', {
        method: 'POST', body: JSON.stringify(input),
      })).group;
    },

    async adminUpdateBookGroup(id: string, input: { name: string; book_ids: string[] }): Promise<void> {
      await request(`/api/admin/book-groups/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(input) });
    },

    async adminDeleteBookGroup(id: string): Promise<void> {
      await request(`/api/admin/book-groups/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    async adminAccessPreview(input: AccessSettings & { user_id?: string }, signal?: AbortSignal): Promise<AccessPreview[]> {
      return (await request<{ books: AccessPreview[] }>('/api/admin/access-preview', {
        method: 'POST', body: JSON.stringify(input), signal,
      })).books;
    },

    adminBookCover(id: string, signal?: AbortSignal): Promise<Blob> {
      return request(`/api/admin/books/${encodeURIComponent(id)}/cover`, { signal, cache: 'no-store' },
        true, false, {}, (response) => response.blob());
    },

    async adminSetBookCover(id: string, file: File): Promise<void> {
      await request(`/api/admin/books/${encodeURIComponent(id)}/cover`, {
        method: 'PUT', body: file, headers: { 'content-type': 'application/octet-stream' },
      });
    },

    async adminDeleteBookCover(id: string): Promise<void> {
      await request(`/api/admin/books/${encodeURIComponent(id)}/cover`, { method: 'DELETE' });
    },

    bookCover(id: string, signal?: AbortSignal): Promise<Blob> {
      return request(`/api/books/${encodeURIComponent(id)}/cover`, { signal, cache: 'no-store' },
        true, false, {}, (response) => response.blob());
    },

    async adminCreateBook(input: {
      title: string; author?: string; summary?: string; age_min?: number | null;
      chapters: Array<{ title: string; text: string }>;
    }): Promise<{ id: string }> {
      return (await request<{ book: { id: string } }>('/api/admin/books', {
        method: 'POST', body: JSON.stringify(input),
      })).book;
    },

    async adminUpdateBook(id: string, input: Record<string, unknown>): Promise<void> {
      await request(`/api/admin/books/${encodeURIComponent(id)}`, {
        method: 'PUT', body: JSON.stringify(input),
      });
    },

    async adminDeleteBookPermanently(id: string, input: BookDeletionInput): Promise<void> {
      await request(`/api/admin/books/${encodeURIComponent(id)}/delete-permanently`, {
        method: 'POST', body: JSON.stringify(input), redirect: 'error',
      });
    },

    async adminUsers(signal?: AbortSignal): Promise<AdminUser[]> {
      return (await request<{ users: AdminUser[] }>('/api/admin/users', { cache: 'no-store', signal })).users;
    },

    async adminCreateUser(input: Record<string, unknown>): Promise<{ id: string }> {
      return (await request<{ user: { id: string } }>('/api/admin/users', {
        method: 'POST', body: JSON.stringify(input),
      })).user;
    },

    async adminUpdateUser(id: string, input: Record<string, unknown>): Promise<void> {
      await request(`/api/admin/users/${encodeURIComponent(id)}`, {
        method: 'PUT', body: JSON.stringify(input),
      });
    },
  };
}

export type AdminLibraryApi = ReturnType<typeof createAdminLibraryApi>;
