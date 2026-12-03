import { describe, expect, it } from "vitest";

import { nextLiquipediaBackoff } from "./liquipediaBackoff";

const now = Date.parse("2026-12-02T21:00:00Z");

describe("nextLiquipediaBackoff", () => {
  it("never shortens a longer pause an overlapping run already saved", () => {
    const saved = { until: now + 15 * 60_000, strikes: 1 };

    expect(nextLiquipediaBackoff(saved, now, null).until).toBe(saved.until);
  });

  it("starts the doubling over once an hour has passed since the last pause", () => {
    const old = { until: now - 61 * 60_000, strikes: 6 };

    expect(nextLiquipediaBackoff(old, now, null)).toEqual({ until: now + 2 * 60_000, strikes: 1 });
  });

  it("stops doubling at an hour", () => {
    const recent = { until: now - 60_000, strikes: 9 };

    expect(nextLiquipediaBackoff(recent, now, null).until).toBe(now + 60 * 60_000);
  });
});
