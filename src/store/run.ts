import type { Snapshot, StoredSnapshot } from "@/domain/model";
import { type LiquipediaClient, LiquipediaRateLimitedError } from "@/liquipedia/client";
import type { MrvlClient } from "@/mrvl/client";

import { refreshHeroMatrix } from "./heroMatrix";
import type { KvStore } from "./kv";
import {
  type LiquipediaBackoff,
  LiquipediaPausedError,
  nextLiquipediaBackoff,
  readLiquipediaBackoff,
  writeLiquipediaBackoff,
} from "./liquipediaBackoff";
import {
  applyLiquipedia,
  emptyStored,
  type LiquipediaChanges,
  nextStored,
  toSnapshot,
} from "./plan";
import { fetchLiquipediaChanges, readStored, writeStored } from "./snapshot";
import {
  fetchStatsChanges,
  noStatsChanges,
  type StatsChanges,
  writeBackfillMisses,
  writeMatchStats,
  writeStatsIndex,
} from "./stats";

// The 2s gap is per isolate, and the cron fires every 60s whether or not the last run finished.
// Stopping new Liquipedia requests at 30s, after at most 8, keeps runs in different isolates
// from overlapping in the usual case; anything left over is still changed in KV, so the next run
// picks it up. Requests that hang until their 10s timeout can still stretch a run past 60s.
const LIQUIPEDIA_REQUESTS_PER_RUN = 8;
const LIQUIPEDIA_RUN_WINDOW_MS = 30_000;

export interface SyncDeps {
  store: KvStore;
  liquipedia: LiquipediaClient;
  mrvl: MrvlClient;
  now: () => number;
}

export interface SyncOutcome {
  snapshot: Snapshot;
  /** Readers would see something new, so open pages should refetch. */
  changed: boolean;
  changedPages: number;
  deferredPages: number;
  removedPages: number;
  newTeams: number;
  updatedStats: number;
  liquipediaPausedUntil: string | null;
}

const NO_LIQUIPEDIA_CHANGES: LiquipediaChanges = {
  updates: {},
  removed: [],
  teams: {},
  deferred: [],
};

async function liquipediaOrBackOff(
  deps: SyncDeps,
  prev: StoredSnapshot,
  backoff: LiquipediaBackoff | null,
): Promise<{ changes: LiquipediaChanges; pausedUntil: number | null }> {
  try {
    const changes = await fetchLiquipediaChanges({
      liquipedia: deps.liquipedia.startRun({
        maxRequests: LIQUIPEDIA_REQUESTS_PER_RUN,
        deadlineAt: deps.now() + LIQUIPEDIA_RUN_WINDOW_MS,
      }),
      store: deps.store,
      prev,
    });

    return { changes, pausedUntil: null };
  } catch (error) {
    if (!(error instanceof LiquipediaRateLimitedError)) throw error;
    const now = deps.now();
    const next = nextLiquipediaBackoff(backoff, now, error.retryAfterMs);
    await writeLiquipediaBackoff(deps.store, next, now);
    console.warn("Liquipedia rate limited the sync; pausing Liquipedia requests", {
      action: error.action,
      retryAfterMs: error.retryAfterMs,
      body: error.body,
      strikes: next.strikes,
      pausedUntil: new Date(next.until).toISOString(),
    });

    return { changes: NO_LIQUIPEDIA_CHANGES, pausedUntil: next.until };
  }
}

async function statsOrNothing(deps: SyncDeps, stored: StoredSnapshot): Promise<StatsChanges> {
  try {
    const now = deps.now();

    return await fetchStatsChanges({
      store: deps.store,
      mrvl: deps.mrvl,
      snapshot: toSnapshot(stored, new Date(now)),
      now,
    });
  } catch (error) {
    console.error("mrvl stats sync failed; scores still come from Liquipedia", error);

    return noStatsChanges();
  }
}

async function heroMatrixOrNothing(deps: SyncDeps): Promise<void> {
  try {
    await refreshHeroMatrix({ store: deps.store, mrvl: deps.mrvl, now: deps.now() });
  } catch (error) {
    console.error("mrvl hero totals sync failed; the rest of the sync is unaffected", error);
  }
}

export async function syncOnce(deps: SyncDeps): Promise<SyncOutcome> {
  const { store } = deps;
  const stored = await readStored(store);
  const prev = stored ?? emptyStored();
  const backoff = await readLiquipediaBackoff(store);

  const { changes: liquipedia, pausedUntil } =
    backoff && deps.now() < backoff.until
      ? { changes: NO_LIQUIPEDIA_CHANGES, pausedUntil: backoff.until }
      : await liquipediaOrBackOff(deps, prev, backoff);

  if (pausedUntil !== null && stored === null) throw new LiquipediaPausedError(pausedUntil);

  const stats = await statsOrNothing(deps, applyLiquipedia(prev, liquipedia));

  const next = nextStored({
    prev,
    liquipedia,
    mapOverrides: stats.mapOverrides,
    builtAt: new Date(deps.now()),
  });

  await writeMatchStats(store, stats.updated);

  if (next) await writeStored(store, next);

  // Last, so a run that fails before here refetches those series and re-emits their map results.
  if (stats.index) await writeStatsIndex(store, stats.index);

  if (stats.misses) await writeBackfillMisses(store, stats.misses);

  await heroMatrixOrNothing(deps);

  return {
    snapshot: toSnapshot(next ?? prev, new Date(deps.now())),
    changed: next !== null || stats.updated.length > 0,
    changedPages: Object.keys(liquipedia.updates).length,
    deferredPages: liquipedia.deferred.length,
    removedPages: liquipedia.removed.length,
    newTeams: Object.keys(liquipedia.teams).length,
    updatedStats: stats.updated.length,
    liquipediaPausedUntil: pausedUntil === null ? null : new Date(pausedUntil).toISOString(),
  };
}
