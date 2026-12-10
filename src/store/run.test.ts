import { describe, expect, it, vi } from "vitest";

import { createLiquipediaClient } from "@/liquipedia/client";
import { createMrvlClient } from "@/mrvl/client";

import {
  AMERICAS,
  AMERICAS_GROUPS,
  fakeClock,
  fakeLiquipedia,
  PACIFIC,
  RECORDED_TITLES,
} from "../../test/fakeLiquipedia";
import {
  fakeMrvl,
  FLY_100T_MRVL_ID,
  type MrvlFakeOptions,
  TLC_SWAMP_MRVL_ID,
} from "../../test/fakeMrvl";
import { memoryKvStore } from "../../test/memoryKv";
import type { KvKey, KvStore } from "./kv";
import { LiquipediaPausedError } from "./liquipediaBackoff";
import { syncOnce } from "./run";
import { readStored } from "./snapshot";
import { STATS_INDEX_KEY, statsKey } from "./stats";

async function read<T>(store: KvStore, key: KvKey<T>): Promise<T> {
  const parsed = await store.get(key);

  if (!parsed?.success) throw new Error(`No valid value at ${key.name}`);

  return parsed.data;
}

const FLY_100T = "kOKqgtPHq4_R2M1";
const TLC_SWAMP = "kOKqgtPHq4_R2M2";

function matchDay({ mrvl: mrvlOptions }: { mrvl?: MrvlFakeOptions } = {}) {
  const clock = fakeClock("2026-10-16T22:30:00Z");
  const store = memoryKvStore({ "titles:v1": RECORDED_TITLES });

  const liquipedia = fakeLiquipedia({
    clock,
    revids: { [AMERICAS]: 60100, [PACIFIC]: 60081, [AMERICAS_GROUPS]: 60050 },
  });

  const mrvl = fakeMrvl(mrvlOptions);

  const deps = {
    store,
    liquipedia: createLiquipediaClient({
      fetch: liquipedia.fetch,
      now: clock.now,
      wait: async (ms) => clock.advance(ms),
    }),
    mrvl: createMrvlClient({ fetch: mrvl.fetch, timeoutMs: 20 }),
    now: clock.now,
  };

  return {
    store,
    liquipedia,
    mrvl,
    clock,
    sync: async () => {
      clock.advance(60_000);

      return syncOnce(deps);
    },
    settle: async () => {
      for (let run = 0; run < 2; run++) {
        clock.advance(60_000);
        await syncOnce(deps);
      }
    },
  };
}

describe("syncOnce on the Grand Finals group stage", () => {
  it("keeps each group's standings through the sync, so the client receives them", async () => {
    const main = "MR Ignite/2026/Grand Finals";
    const groups = `${main}/Group Stage`;
    const clock = fakeClock("2026-11-23T20:00:00Z");
    const store = memoryKvStore({ "titles:v1": [main, groups] });

    const liquipedia = fakeLiquipedia({
      clock,
      revids: { [main]: 62966, [groups]: 62972 },
      contentsFile: "grand-finals-matches.json",
    });

    await syncOnce({
      store,
      liquipedia: createLiquipediaClient({
        fetch: liquipedia.fetch,
        now: clock.now,
        wait: async (ms) => clock.advance(ms),
      }),
      mrvl: createMrvlClient({ fetch: fakeMrvl().fetch, timeoutMs: 20 }),
      now: clock.now,
    });

    const stored = await readStored(store);

    expect(stored?.pages[groups]?.groups.map((g) => g.title)).toEqual(["Group A", "Group B"]);
    expect(stored?.pages[main]?.groups).toEqual([]);
  });

  it("keeps both groups from the page as Liquipedia writes it on day 2, with a day list per round", async () => {
    const groups = "MR Ignite/2026/Grand Finals/Group Stage";
    const clock = fakeClock("2026-11-24T19:00:00Z");
    const store = memoryKvStore({ "titles:v1": [groups] });

    const liquipedia = fakeLiquipedia({
      clock,
      revids: { [groups]: 63030 },
      contentsFile: "group-stage-day2.json",
    });

    await syncOnce({
      store,
      liquipedia: createLiquipediaClient({
        fetch: liquipedia.fetch,
        now: clock.now,
        wait: async (ms) => clock.advance(ms),
      }),
      mrvl: createMrvlClient({ fetch: fakeMrvl().fetch, timeoutMs: 20 }),
      now: clock.now,
    });

    const stored = await readStored(store);

    expect(stored?.pages[groups]?.groups.map((g) => [g.title, g.matchGroups.length])).toEqual([
      ["Group A", 3],
      ["Group B", 3],
    ]);
  });

  it("re-reads a page stored without groups at the same revision, so the parser fix reaches production", async () => {
    const groups = "MR Ignite/2026/Grand Finals/Group Stage";
    const clock = fakeClock("2026-11-24T19:00:00Z");

    const store = memoryKvStore({
      "titles:v1": [groups],
      snapshot: {
        version: 10,
        pages: {
          [groups]: {
            revid: 63030,
            updatedAt: "2026-11-24T18:05:43Z",
            event: null,
            matches: [],
            groups: [],
          },
        },
        teams: {},
        mapOverrides: {},
        builtAt: "2026-11-24T18:15:31Z",
      },
    });

    const liquipedia = fakeLiquipedia({
      clock,
      revids: { [groups]: 63030 },
      contentsFile: "group-stage-day2.json",
    });

    await syncOnce({
      store,
      liquipedia: createLiquipediaClient({
        fetch: liquipedia.fetch,
        now: clock.now,
        wait: async (ms) => clock.advance(ms),
      }),
      mrvl: createMrvlClient({ fetch: fakeMrvl().fetch, timeoutMs: 20 }),
      now: clock.now,
    });

    const stored = await readStored(store);

    expect(stored?.pages[groups]?.groups.map((g) => g.title)).toEqual(["Group A", "Group B"]);
  });
});

describe("syncOnce when Liquipedia changes how it lists a group's matches", () => {
  const groups = "MR Ignite/2026/Grand Finals/Group Stage";

  async function syncGroupPage(contentsFile: string, revid: number, rename: boolean) {
    const clock = fakeClock("2026-11-24T19:00:00Z");
    const store = memoryKvStore({ "titles:v1": [groups] });
    const liquipedia = fakeLiquipedia({ clock, revids: { [groups]: revid }, contentsFile });

    const answer: typeof fetch = async (input, init) => {
      const response = await liquipedia.fetch(input, init);

      if (!rename) return response;

      return new Response((await response.text()).replaceAll("matchgroups=", "matchlists="), {
        status: response.status,
        headers: response.headers,
      });
    };

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await syncOnce({
        store,
        liquipedia: createLiquipediaClient({
          fetch: answer,
          now: clock.now,
          wait: async (ms) => clock.advance(ms),
        }),
        mrvl: createMrvlClient({ fetch: fakeMrvl().fetch, timeoutMs: 20 }),
        now: clock.now,
      });

      return {
        stored: await readStored(store),
        warnings: warn.mock.calls.filter(([message]) =>
          String(message).startsWith("Dropping all the group standings"),
        ),
      };
    } finally {
      warn.mockRestore();
    }
  }

  it.each([
    ["the single list day 1 used", "grand-finals-matches.json", 62972],
    ["the per-day lists from day 2", "group-stage-day2.json", 63030],
  ])(
    "logs the page, its revision and how many groups it listed when %s is renamed",
    async (_layout, file, revid) => {
      const { stored, warnings } = await syncGroupPage(file, revid, true);

      expect(stored?.pages[groups]?.groups).toEqual([]);
      expect(warnings).toEqual([[expect.any(String), { title: groups, revid, listed: 2 }]]);
    },
  );

  it("logs nothing when the page's groups are read", async () => {
    const { stored, warnings } = await syncGroupPage("group-stage-day2.json", 63030, false);

    expect(stored?.pages[groups]?.groups).toHaveLength(2);
    expect(warnings).toEqual([]);
  });
});

describe("syncOnce on match day", () => {
  it("writes nothing and publishes nothing when neither Liquipedia nor mrvl changed", async () => {
    const day = matchDay();
    await day.settle();
    day.store.resetPuts();

    const outcome = await day.sync();

    expect(day.store.putCounts()).toEqual({});
    expect(outcome.changed).toBe(false);
  });

  it("builds a cold store with one snapshot write even when mrvl adds map results", async () => {
    const day = matchDay();

    const outcome = await day.sync();

    expect(day.store.putCounts()).toEqual({
      snapshot: 1,
      [`stats:v2:${FLY_100T}`]: 1,
      "stats-index:v2": 1,
      "stats-backfill-misses:v1": 1,
    });
    expect(outcome.changed).toBe(true);
  });

  it("costs one snapshot write for a changed Liquipedia page plus new mrvl map results", async () => {
    const day = matchDay({ mrvl: { down: true } });
    await day.sync();
    day.store.resetPuts();
    day.mrvl.settings.down = false;
    day.liquipedia.revids[AMERICAS] = 60101;

    const outcome = await day.sync();

    expect(day.store.putCounts()).toEqual({
      snapshot: 1,
      [`stats:v2:${FLY_100T}`]: 1,
      "stats-index:v2": 1,
      "stats-backfill-misses:v1": 1,
    });
    expect(outcome.changedPages).toBe(1);
    const stored = await readStored(day.store);
    expect(stored?.pages[AMERICAS]?.revid).toBe(60101);
    expect(stored?.mapOverrides[FLY_100T]?.map((m) => m.winner)).toEqual([2, 1, 1, 1]);
  });

  it("a slow Liquipedia still commits changed pages within a few runs instead of refetching them forever", async () => {
    // 16s responses: contents arrive at 32s, so every follow-up lookup misses the 30s window.
    const day = matchDay();
    day.liquipedia.settings.latencyMs = 16_000;
    const runOffsets: number[][] = [];
    const runPuts: Record<string, number>[] = [];

    for (let run = 0; run < 4; run++) {
      const startsAt = day.clock.now() + 60_000;
      const before = day.liquipedia.requests.length;
      day.store.resetPuts();
      await day.sync();
      runOffsets.push(day.liquipedia.requests.slice(before).map((r) => r.at - startsAt));
      runPuts.push(day.store.putCounts());
    }

    const stored = await readStored(day.store);
    expect(Object.keys(stored?.pages ?? {}).sort()).toEqual([...RECORDED_TITLES].sort());
    expect(stored?.teams["Liquid Citadel"]).toEqual({
      short: "TLC",
      logoDark: null,
      logoLight: null,
    });
    const contents = day.liquipedia.requests.filter((r) => r.params.get("rvprop") === "content");
    expect(contents).toHaveLength(1);
    expect(runOffsets).toEqual([[0, 16_000], [0, 16_000], [0, 16_000], [0]]);
    expect(runPuts.map((puts) => puts.snapshot ?? 0)).toEqual([1, 1, 1, 0]);
  });

  it("commits a found event icon with its page and doesn't look it up again on the page's next edit", async () => {
    const day = matchDay();
    const iconUrl = "https://liquipedia.net/commons/images/thumb/MRIG_Americas_allmode.png";
    day.liquipedia.settings.images = { "MRIG Americas allmode.png": iconUrl };

    await day.sync();

    expect(day.store.putCounts().snapshot).toBe(1);
    expect((await readStored(day.store))?.pages[AMERICAS]?.event?.iconUrl).toBe(iconUrl);

    day.liquipedia.revids[AMERICAS] = 60101;
    const before = day.liquipedia.requests.length;
    await day.sync();

    const lookups = day.liquipedia.requests
      .slice(before)
      .filter((r) => r.params.get("prop") === "imageinfo");

    expect(lookups).toEqual([]);
    const americas = (await readStored(day.store))?.pages[AMERICAS];
    expect([americas?.revid, americas?.event?.iconUrl]).toEqual([60101, iconUrl]);
  });

  it("still saves Liquipedia's changes when mrvl is down", async () => {
    const day = matchDay({ mrvl: { down: true } });

    const outcome = await day.sync();

    expect(day.store.putCounts()).toEqual({ snapshot: 1 });
    expect(outcome.changed).toBe(true);
    expect(outcome.snapshot.matches.map((m) => m.id)).toContain(TLC_SWAMP);
  });

  it("rewrites neither stats nor the snapshot when mrvl re-saves a series with identical stats", async () => {
    const day = matchDay();
    await day.settle();
    day.store.resetPuts();
    day.mrvl.settings.resaved = [FLY_100T_MRVL_ID];
    const earlierRequests = day.mrvl.requests.length;

    const outcome = await day.sync();

    const refetched = day.mrvl.requests
      .slice(earlierRequests)
      .filter((r) => r.path === "matches:getPageData");

    expect(refetched.map((r) => r.args.id)).toEqual([FLY_100T_MRVL_ID]);
    expect(day.store.putCounts()).toEqual({ "stats-index:v2": 1 });
    expect(outcome.changed).toBe(false);
  });

  it("refetches a recent series indexed before draft order was kept, once", async () => {
    const day = matchDay();
    await day.sync();
    const key = statsKey(FLY_100T);
    const stored = await read(day.store, key);
    await day.store.put(key, { ...stored, maps: stored.maps.map((m) => ({ ...m, draft: null })) });
    const index = await read(day.store, STATS_INDEX_KEY);
    const entry = index[FLY_100T];

    if (!entry) throw new Error("FLY–100T should be indexed after the first sync");
    await day.store.put(STATS_INDEX_KEY, {
      ...index,
      [FLY_100T]: { sourceMatchId: FLY_100T_MRVL_ID, sourceUpdatedAt: entry.sourceUpdatedAt },
    });

    const pageRequests = () =>
      day.mrvl.requests.filter(
        (r) => r.path === "matches:getPageData" && r.args.id === FLY_100T_MRVL_ID,
      ).length;

    const before = pageRequests();

    await day.sync();
    await day.sync();

    expect(pageRequests() - before).toBe(1);
    const backfilled = await read(day.store, key);
    expect(backfilled.maps.every((m) => m.draft?.length === 14)).toBe(true);
  });

  it("refetches a recent series indexed before per-hero lines were kept, once", async () => {
    const day = matchDay();
    await day.sync();
    const key = statsKey(FLY_100T);
    const stored = await read(day.store, key);

    const withoutLines = {
      ...stored,
      maps: stored.maps.map((m) => ({
        ...m,
        teams: m.teams.map((t) => ({
          ...t,
          players: t.players.map((p) => ({
            ...p,
            heroes: p.heroes.map(({ line: _, ...h }) => h),
          })),
        })),
      })),
    };

    await day.store.put(key, withoutLines);
    const index = await read(day.store, STATS_INDEX_KEY);
    const entry = index[FLY_100T];

    if (!entry) throw new Error("FLY–100T should be indexed after the first sync");
    await day.store.put(STATS_INDEX_KEY, {
      ...index,
      [FLY_100T]: {
        sourceMatchId: FLY_100T_MRVL_ID,
        sourceUpdatedAt: entry.sourceUpdatedAt,
        draftOrder: true,
      },
    });

    const pageRequests = () =>
      day.mrvl.requests.filter(
        (r) => r.path === "matches:getPageData" && r.args.id === FLY_100T_MRVL_ID,
      ).length;

    const before = pageRequests();

    await day.sync();
    await day.sync();

    expect(pageRequests() - before).toBe(1);
    const backfilled = await read(day.store, key);

    const heroes = backfilled.maps.flatMap((m) =>
      m.teams.flatMap((t) => t.players.flatMap((p) => p.heroes)),
    );

    expect(heroes.length).toBeGreaterThan(0);
    expect(heroes.every((h) => h.line)).toBe(true);
  });

  it("still saves Liquipedia's changes when an mrvl series' stats fail our schema", async () => {
    const day = matchDay({ mrvl: { misnumbered: [FLY_100T_MRVL_ID] } });

    const outcome = await day.sync();

    expect(day.store.putCounts()).toEqual({
      snapshot: 1,
      "stats-index:v2": 1,
      "stats-backfill-misses:v1": 1,
    });
    expect(outcome.updatedStats).toBe(0);
  });

  it("doesn't let one failing mrvl series page hold back the others, and retries it next run", async () => {
    const day = matchDay({ mrvl: { failingPages: [TLC_SWAMP_MRVL_ID] } });

    await day.sync();

    expect(day.store.putCounts()).toEqual({
      snapshot: 1,
      [`stats:v2:${FLY_100T}`]: 1,
      "stats-index:v2": 1,
      "stats-backfill-misses:v1": 1,
    });
    day.mrvl.settings.failingPages = [];
    const earlierRequests = day.mrvl.requests.length;
    await day.sync();

    const fetched = day.mrvl.requests
      .slice(earlierRequests)
      .filter((r) => r.path === "matches:getPageData");

    expect(fetched[0]?.args.id).toBe(TLC_SWAMP_MRVL_ID);
  });

  it("skips an mrvl series page that never answers instead of dropping every series' stats", async () => {
    const day = matchDay({ mrvl: { hangingPages: [TLC_SWAMP_MRVL_ID] } });

    await day.sync();

    expect(day.store.putCounts()).toEqual({
      snapshot: 1,
      [`stats:v2:${FLY_100T}`]: 1,
      "stats-index:v2": 1,
      "stats-backfill-misses:v1": 1,
    });
  });
});

describe("syncOnce when Liquipedia rate limits the Worker", () => {
  async function rateLimitedDay(retryAfter: string | null = null) {
    const day = matchDay();
    await day.sync();
    day.liquipedia.settings.rateLimit = { retryAfter };

    return day;
  }

  async function attemptTimes(day: ReturnType<typeof matchDay>, minutes: number) {
    const from = day.liquipedia.requests.length;

    for (let run = 0; run < minutes; run++) await day.sync();

    return day.liquipedia.requests.slice(from).map((r) => r.at);
  }

  const MINUTE = 60_000;
  const CRON_SLACK = MINUTE + 5_000;

  it("keeps the stored scores and resolves instead of throwing on the 429 the cron hit on 2 December", async () => {
    const day = await rateLimitedDay();
    const warn = vi.spyOn(console, "warn");
    const before = await readStored(day.store);

    try {
      const outcome = await day.sync();

      expect(outcome.changed).toBe(false);
      expect(outcome.liquipediaPausedUntil).not.toBeNull();
      expect(await readStored(day.store)).toEqual(before);
      expect(warn).toHaveBeenCalledWith(
        "Pausing Liquipedia requests",
        expect.objectContaining({
          trigger: "rate-limited",
          action: "query",
          strikes: 1,
          retryAfterPresent: false,
          retryAfter: "absent",
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("sends nothing to Liquipedia for 2 minutes, then 4 after another 429, while mrvl keeps going", async () => {
    const day = await rateLimitedDay();
    const mrvlBefore = day.mrvl.requests.length;
    const [first = 0, second = 0, third = 0, ...rest] = await attemptTimes(day, 8);

    expect(rest).toEqual([]);
    expect(second - first).toBeGreaterThanOrEqual(2 * MINUTE);
    expect(second - first).toBeLessThan(2 * MINUTE + CRON_SLACK);
    expect(third - second).toBeGreaterThanOrEqual(4 * MINUTE);
    expect(third - second).toBeLessThan(4 * MINUTE + CRON_SLACK);
    expect(day.mrvl.requests.length).toBeGreaterThan(mrvlBefore);
  });

  it.each([
    ["15 minutes", "900", 15 * MINUTE],
    ["two hours, past its own one-hour cap", "7200", 120 * MINUTE],
  ])("waits out a Retry-After of %s", async (_label, header, waitMs) => {
    const day = await rateLimitedDay(header);
    const [first = 0, second = 0] = await attemptTimes(day, waitMs / MINUTE + 3);

    expect(second - first).toBeGreaterThanOrEqual(waitMs);
    expect(second - first).toBeLessThan(waitMs + CRON_SLACK);
  });

  it("logs the Retry-After Liquipedia sent, so a present header reads differently from an absent one", async () => {
    const day = await rateLimitedDay("900");
    day.liquipedia.settings.rateLimit = {
      retryAfter: "900",
      page: '<div class="reason">Too many requests from this IP.</div>',
    };
    const warn = vi.spyOn(console, "warn");

    try {
      await day.sync();

      expect(warn).toHaveBeenCalledWith(
        "Pausing Liquipedia requests",
        expect.objectContaining({
          retryAfterPresent: true,
          retryAfter: "900",
          retryAfterMs: 900_000,
          reason: "Too many requests from this IP.",
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("pauses after a request that never answers, as one did on 3 December, and counts it with later 429s", async () => {
    const day = matchDay();
    await day.sync();
    day.liquipedia.settings.timeout = true;
    const warn = vi.spyOn(console, "warn");

    try {
      const outcome = await day.sync();

      expect(outcome.liquipediaPausedUntil).not.toBeNull();
      expect(warn).toHaveBeenCalledWith(
        "Pausing Liquipedia requests",
        expect.objectContaining({ trigger: "timeout", action: "query", strikes: 1 }),
      );

      day.liquipedia.settings.timeout = false;
      day.liquipedia.settings.rateLimit = { retryAfter: null };
      const timedOutAt = day.liquipedia.requests.at(-1)?.at ?? 0;
      const [next = 0, ...rest] = await attemptTimes(day, 4);

      expect(rest).toEqual([]);
      expect(next - timedOutAt).toBeGreaterThanOrEqual(2 * MINUTE);
      expect(next - timedOutAt).toBeLessThan(2 * MINUTE + CRON_SLACK);
      expect(warn).toHaveBeenLastCalledWith(
        "Pausing Liquipedia requests",
        expect.objectContaining({ trigger: "rate-limited", strikes: 2 }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("fails rather than saving an empty site when the limit hits before any snapshot exists", async () => {
    const day = matchDay();
    day.liquipedia.settings.rateLimit = { retryAfter: null };

    await expect(day.sync()).rejects.toBeInstanceOf(LiquipediaPausedError);
    await expect(day.sync()).rejects.toBeInstanceOf(LiquipediaPausedError);
    expect(day.liquipedia.requests).toHaveLength(1);
    expect(await readStored(day.store)).toBeNull();
  });

  it("picks Liquipedia's edits up again once the limit lifts", async () => {
    const day = await rateLimitedDay();

    await day.sync();
    day.liquipedia.settings.rateLimit = null;
    day.liquipedia.revids[AMERICAS] = 60101;
    await attemptTimes(day, 3);

    expect((await readStored(day.store))?.pages[AMERICAS]?.revid).toBe(60101);
  });
});
