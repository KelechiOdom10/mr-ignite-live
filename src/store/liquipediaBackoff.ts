import { z } from "zod";

import { kvKey, type KvStore } from "./kv";

const LiquipediaBackoffSchema = z.object({
  until: z.number(),
  strikes: z.number().int().positive(),
});

export type LiquipediaBackoff = z.infer<typeof LiquipediaBackoffSchema>;

export class LiquipediaPausedError extends Error {
  override name = "LiquipediaPausedError";
  constructor(readonly until: number) {
    super(
      `Liquipedia requests are paused before a first snapshot exists; retrying after ${new Date(until).toISOString()}`,
    );
  }
}

const BACKOFF_KEY = kvKey("liquipedia-backoff:v1", LiquipediaBackoffSchema);

const FIRST_PAUSE_MS = 2 * 60_000;
const MAX_PAUSE_MS = 60 * 60_000;
const STRIKE_MEMORY_MS = 60 * 60_000;

export async function readLiquipediaBackoff(store: KvStore): Promise<LiquipediaBackoff | null> {
  const parsed = await store.get(BACKOFF_KEY);

  return parsed?.success ? parsed.data : null;
}

export function nextLiquipediaBackoff(
  prev: LiquipediaBackoff | null,
  now: number,
  retryAfterMs: number | null,
): LiquipediaBackoff {
  const strikes = prev && now - prev.until < STRIKE_MEMORY_MS ? prev.strikes + 1 : 1;
  const pauseMs = Math.min(FIRST_PAUSE_MS * 2 ** (strikes - 1), MAX_PAUSE_MS);

  const until = now + Math.max(pauseMs, retryAfterMs ?? 0);

  return { until: Math.max(until, prev?.until ?? 0), strikes };
}

export async function writeLiquipediaBackoff(
  store: KvStore,
  backoff: LiquipediaBackoff,
  now: number,
): Promise<void> {
  const ttl = Math.ceil((backoff.until - now + STRIKE_MEMORY_MS) / 1000);
  await store.put(BACKOFF_KEY, backoff, { ttl });
}
