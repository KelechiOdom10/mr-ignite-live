import { describe, expect, it } from "vitest";

import { liquipediaFixture } from "../../test/fixtures";
import type { Json } from "../../test/json";
import {
  createLiquipediaClient,
  LIQUIPEDIA_USER_AGENT,
  LiquipediaApiError,
  LiquipediaBudgetSpentError,
  LiquipediaHttpError,
  LiquipediaRateLimitedError,
  LiquipediaResponseError,
  LiquipediaTimeoutError,
} from "./client";

function fakeFetch(respond: () => Response) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init });

    return respond();
  };

  return { fetchImpl, calls };
}

const json =
  (body: Json, status = 200) =>
  () =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const hangingFetch: typeof fetch = (_input, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  });

const noWait = async () => {};
const unlimited = { maxRequests: Infinity, deadlineAt: Infinity };

function pacedClient() {
  let clock = 1_000;
  const waits: number[] = [];
  const { fetchImpl, calls } = fakeFetch(json(liquipediaFixture("revisions.json")));

  const client = createLiquipediaClient({
    fetch: fetchImpl,
    now: () => clock,
    minGapMs: 2_000,
    wait: async (ms) => {
      waits.push(ms);
      clock += ms;
    },
  });

  return {
    client,
    waits,
    calls,
    advance(ms: number) {
      clock += ms;
    },
  };
}

describe("createLiquipediaClient", () => {
  it("maps recorded revisions and skips a missing page", async () => {
    const { fetchImpl } = fakeFetch(json(liquipediaFixture("revisions.json")));
    const client = createLiquipediaClient({ fetch: fetchImpl, wait: noWait }).startRun(unlimited);
    const revs = await client.fetchRevisions(["a", "b", "c"]);
    expect([...revs.keys()]).toEqual([
      "MR Ignite/2026/Stage 2/Americas",
      "MR Ignite/2026/Stage 2/EMEA",
    ]);
    expect(revs.get("MR Ignite/2026/Stage 2/Americas")).toEqual({
      revid: 60100,
      timestamp: "2026-10-16T22:22:40Z",
    });
  });

  it("identifies itself as Liquipedia's API terms require", async () => {
    const { fetchImpl, calls } = fakeFetch(json(liquipediaFixture("revisions.json")));
    await createLiquipediaClient({ fetch: fetchImpl, wait: noWait })
      .startRun(unlimited)
      .fetchRevisions(["a"]);
    expect(new Headers(calls[0]?.init?.headers).get("User-Agent")).toBe(LIQUIPEDIA_USER_AGENT);
    expect(calls[0]?.url).toContain("formatversion=2");
  });

  it("waits out the minimum gap between requests, even across runs in one isolate", async () => {
    const paced = pacedClient();
    await paced.client.startRun(unlimited).fetchRevisions(["a"]);
    paced.advance(500);
    await paced.client.startRun(unlimited).fetchRevisions(["a"]);
    expect(paced.waits).toEqual([1_500]);
  });

  it("refuses requests past a run's request budget, so one run can't keep hitting Liquipedia", async () => {
    const paced = pacedClient();
    const run = paced.client.startRun({ maxRequests: 2, deadlineAt: Infinity });
    await run.fetchRevisions(["a"]);
    await run.fetchRevisions(["a"]);
    await expect(run.fetchRevisions(["a"])).rejects.toBeInstanceOf(LiquipediaBudgetSpentError);
    expect(paced.calls).toHaveLength(2);
  });

  it("never starts a request after the run's deadline, even when the gap wait would cross it", async () => {
    const paced = pacedClient();
    const run = paced.client.startRun({ maxRequests: 10, deadlineAt: 2_500 });
    await run.fetchRevisions(["a"]);
    await expect(run.fetchRevisions(["a"])).rejects.toBeInstanceOf(LiquipediaBudgetSpentError);
    expect(paced.waits).toEqual([]);
    expect(paced.calls).toHaveLength(1);
  });

  it("splits more than 50 titles across requests", async () => {
    const { fetchImpl, calls } = fakeFetch(json(liquipediaFixture("revisions.json")));
    const titles = Array.from({ length: 51 }, (_, i) => `Page ${i}`);
    await createLiquipediaClient({ fetch: fetchImpl, wait: noWait })
      .startRun(unlimited)
      .fetchRevisions(titles);
    expect(calls).toHaveLength(2);
  });

  it("raises the recorded API error as a typed error", async () => {
    const { fetchImpl } = fakeFetch(json(liquipediaFixture("api-error.json")));

    const call = createLiquipediaClient({ fetch: fetchImpl, wait: noWait })
      .startRun(unlimited)
      .listPages("x");

    await expect(call).rejects.toBeInstanceOf(LiquipediaApiError);
    await expect(call).rejects.toMatchObject({ code: "badvalue" });
  });

  it("distinguishes rate limiting from other HTTP failures", async () => {
    const limited = fakeFetch(json({}, 429)).fetchImpl;
    const down = fakeFetch(json({}, 503)).fetchImpl;

    const rateCall = createLiquipediaClient({ fetch: limited, wait: noWait })
      .startRun(unlimited)
      .listPages("x");

    await expect(rateCall).rejects.toBeInstanceOf(LiquipediaRateLimitedError);

    const downCall = createLiquipediaClient({ fetch: down, wait: noWait })
      .startRun(unlimited)
      .listPages("x");

    await expect(downCall).rejects.toBeInstanceOf(LiquipediaHttpError);
    await expect(downCall).rejects.not.toBeInstanceOf(LiquipediaRateLimitedError);
  });

  it.each([
    ["seconds", "120", 120_000],
    ["an HTTP date", "Wed, 02 Dec 2026 21:05:00 GMT", 300_000],
    ["nothing", null, null],
    ["a value no date can hold", "1e300", null],
    ["more seconds than a date can hold", "9".repeat(20), null],
  ])(
    "keeps the Retry-After and reason of a 429 so the log says how long to wait, given %s",
    async (_form, header, expected) => {
      const limited = fakeFetch(
        () =>
          new Response("Too many requests", {
            status: 429,
            headers: header === null ? {} : { "Retry-After": header },
          }),
      ).fetchImpl;

      const call = createLiquipediaClient({
        fetch: limited,
        wait: noWait,
        now: () => Date.parse("2026-12-02T21:00:00Z"),
      })
        .startRun(unlimited)
        .fetchRevisions(["MR Ignite/2026/Grand Finals"]);

      await expect(call).rejects.toMatchObject({
        status: 429,
        retryAfter: header,
        retryAfterMs: expected,
        reason: "Too many requests",
      });
    },
  );

  const RATE_LIMITED_PAGE_START =
    '<!DOCTYPE HTML><title>Rate Limited - Liquipedia</title><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><style type=text/css>body{margin:40px auto;max-width:700px;line-height:1.6;font-size:18px;color:#444;padding:0 10px}h1{line-height:1.2}.reason{display:none}</style>';

  function rateLimitedPage(after: string) {
    return `${RATE_LIMITED_PAGE_START}<h1>Rate Limited</h1><p>Please slow down.</p>${after}`;
  }

  function reasonOf(page: string, headers: Record<string, string> = {}) {
    const limited = fakeFetch(() => new Response(page, { status: 429, headers })).fetchImpl;

    return createLiquipediaClient({ fetch: limited, wait: noWait })
      .startRun(unlimited)
      .fetchRevisions(["MR Ignite/2026/Grand Finals"]);
  }

  it.each([
    ["a quoted class", '<div class="reason">\n  Too many requests\n  from this IP.  </div>'],
    ["an unquoted class", "<p class=reason>Too many requests <b>from this IP.</b></p>"],
    ["one class among several", "<div class='small reason'>Too many requests from this IP.</div>"],
    [
      "decoys before it",
      '<!-- <div class="reason">old</div> --><span data-class="reason">no</span><i class="not-reason">no</i><div class="reason">Too many requests from this IP.</div>',
    ],
  ])(
    "reads the .reason text, not the styles, from a synthetic page on the recorded start, given %s",
    async (_markup, reasonElement) => {
      await expect(reasonOf(rateLimitedPage(reasonElement))).rejects.toMatchObject({
        reason: "Too many requests from this IP.",
      });
    },
  );

  it("falls back to the page's words without its styles when it has no .reason element", async () => {
    await expect(reasonOf(rateLimitedPage(""))).rejects.toMatchObject({
      reason: "Rate Limited - Liquipedia Rate Limited Please slow down.",
    });
  });

  it("reads only the start of a huge 429 page and still keeps its Retry-After", async () => {
    const page = rateLimitedPage(`${"x ".repeat(20_000)}<div class="reason">Too far down.</div>`);
    const call = reasonOf(page, { "Retry-After": "120" });

    await expect(call).rejects.toBeInstanceOf(LiquipediaRateLimitedError);
    await expect(call).rejects.toMatchObject({ retryAfter: "120", retryAfterMs: 120_000 });
    await expect(call).rejects.not.toMatchObject({ reason: "Too far down." });
  });

  it("classifies a timeout while reading the body as a timeout, not a parse failure", async () => {
    const stalled = new ReadableStream({
      start(controller) {
        controller.error(
          new DOMException("The operation was aborted due to timeout", "TimeoutError"),
        );
      },
    });

    const { fetchImpl } = fakeFetch(() => new Response(stalled, { status: 200 }));

    const call = createLiquipediaClient({ fetch: fetchImpl, wait: noWait })
      .startRun(unlimited)
      .listPages("x");

    await expect(call).rejects.toBeInstanceOf(LiquipediaTimeoutError);
  });

  it("still reports a 429 and its Retry-After when the body breaks off", async () => {
    const broken = new ReadableStream({
      start(controller) {
        controller.error(new TypeError("Network connection lost"));
      },
    });

    const limited = fakeFetch(
      () => new Response(broken, { status: 429, headers: { "Retry-After": "600" } }),
    ).fetchImpl;

    const call = createLiquipediaClient({ fetch: limited, wait: noWait })
      .startRun(unlimited)
      .fetchRevisions(["MR Ignite/2026/Grand Finals"]);

    await expect(call).rejects.toBeInstanceOf(LiquipediaRateLimitedError);
    await expect(call).rejects.toMatchObject({ retryAfterMs: 600_000, reason: null });
  });

  it("rejects a response with an unexpected shape instead of trusting it", async () => {
    const { fetchImpl } = fakeFetch(json({ query: { allpages: "nope" } }));

    const call = createLiquipediaClient({ fetch: fetchImpl, wait: noWait })
      .startRun(unlimited)
      .listPages("x");

    await expect(call).rejects.toBeInstanceOf(LiquipediaResponseError);
  });

  it("gives up on a request that never answers, so a dead connection can't stall every later sync", async () => {
    const call = createLiquipediaClient({ fetch: hangingFetch, wait: noWait, timeoutMs: 20 })
      .startRun(unlimited)
      .listPages("x");

    await expect(call).rejects.toBeInstanceOf(LiquipediaTimeoutError);
  });
});
