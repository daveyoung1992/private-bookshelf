import { createHash } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { normalizeIp } from "./config.ts";

/** Forwarding headers are accepted only from explicitly trusted direct peers. */
export function clientIp(peerAddress: string | undefined, headers: IncomingHttpHeaders, trustedProxies: readonly string[]): string {
  const peer = normalizeIp(peerAddress);
  if (!peer) return "unknown";
  if (!trustedProxies.includes(peer)) return peer;

  const realIp = headers["x-real-ip"];
  const forwarded = headers["x-forwarded-for"];
  return normalizeIp(typeof realIp === "string" ? realIp : undefined) ??
    normalizeIp(typeof forwarded === "string" ? forwarded.split(",").at(-1) : undefined) ?? peer;
}

export function attemptedUsernameFingerprint(username: string): string {
  // Login usernames are case-sensitive, so distinct accounts keep separate keys.
  return createHash("sha256").update(username).digest("hex");
}

const WINDOW_MS = 5 * 60 * 1000;
const MAX_ENTRIES = 4096; // Per dimension; rotating usernames cannot evict source counters.
const MAX_IN_FLIGHT = 8;

type Bucket = { failures: number; pending: number; expiresAt: number };

/** In-memory failure limits for a reader address and its individual accounts. */
export class LoginGuard {
  private readonly sources = new Map<string, Bucket>();
  private readonly pairs = new Map<string, Bucket>();
  private inFlight = 0;
  private readonly now: () => number;

  constructor(now = Date.now) {
    this.now = now;
  }

  async attempt<T>(ip: string, username: string, verify: () => Promise<T | null>): Promise<{ result: T | null } | { retryAfter: number }> {
    if (this.inFlight >= MAX_IN_FLIGHT) return { retryAfter: 1 };
    const now = this.now();
    const source = this.bucket(this.sources, ip, now);
    const sourceWait = this.retryAfter(source, 30, now);
    if (sourceWait) return { retryAfter: sourceWait };
    const pair = this.bucket(this.pairs, `${ip}:${attemptedUsernameFingerprint(username)}`, now);
    const pairWait = this.retryAfter(pair, 5, now);
    if (pairWait) return { retryAfter: pairWait };

    // Reserve capacity before yielding to scrypt. Concurrent failures cannot
    // all pass the same limit, and the worker queue stays bounded.
    this.inFlight++;
    source.pending++;
    pair.pending++;
    try {
      const result = await verify();
      if (result === null) {
        source.failures++;
        pair.failures++;
      } else {
        pair.failures = 0;
      }
      return { result };
    } finally {
      this.inFlight--;
      source.pending--;
      pair.pending--;
    }
  }

  private retryAfter(bucket: Bucket, limit: number, now: number): number {
    if (bucket.failures >= limit) return Math.max(1, Math.ceil((bucket.expiresAt - now) / 1000));
    return bucket.failures + bucket.pending >= limit ? 1 : 0;
  }

  private bucket(buckets: Map<string, Bucket>, key: string, now: number): Bucket {
    const existing = buckets.get(key);
    if (existing) {
      if (existing.expiresAt <= now) {
        existing.failures = 0;
        existing.expiresAt = now + WINDOW_MS;
      }
      return existing;
    }
    if (buckets.size >= MAX_ENTRIES) {
      for (const [oldest, bucket] of buckets) {
        // Keep reservations until their verification completes.
        if (bucket.pending === 0) {
          buckets.delete(oldest);
          break;
        }
      }
    }
    const bucket = { failures: 0, pending: 0, expiresAt: now + WINDOW_MS };
    buckets.set(key, bucket);
    return bucket;
  }
}
