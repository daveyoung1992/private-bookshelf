import { documentExtension } from './import-staging.ts';

export function bookFormat(filename: string): string | null {
  return /\.txt$/iu.test(filename) ? 'TXT' : documentExtension(filename)?.toUpperCase() ?? null;
}
