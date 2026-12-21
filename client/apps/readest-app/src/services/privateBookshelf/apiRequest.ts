export type Request = <T>(path: string, init?: RequestInit, authenticated?: boolean, retried?: boolean,
  query?: Record<string, string | undefined>, decode?: (response: Response) => Promise<T>) => Promise<T>;
