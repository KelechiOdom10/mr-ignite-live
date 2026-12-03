import { z } from "zod";

export const LIQUIPEDIA_API = "https://liquipedia.net/marvelrivals/api.php";

// Liquipedia's API terms require an identifying User-Agent and gzip, and ask for ≤1 query per 2s.
export const LIQUIPEDIA_USER_AGENT =
  "RivalsHub/0.1 (personal Marvel Rivals site; contact via github.com/KelechiOdom10)";

const DEFAULT_MIN_GAP_MS = 2100;

// A dead connection otherwise hangs the in-flight sync until the runtime gives up, tens of minutes later.
const DEFAULT_TIMEOUT_MS = 10_000;
const TITLES_PER_QUERY = 50;

export class LiquipediaHttpError extends Error {
  override name = "LiquipediaHttpError";
  constructor(
    readonly status: number,
    readonly action: string,
  ) {
    super(`Liquipedia returned HTTP ${status} for ${action}`);
  }
}

export class LiquipediaRateLimitedError extends LiquipediaHttpError {
  override name = "LiquipediaRateLimitedError";
  constructor(
    action: string,
    readonly retryAfter: string | null,
    readonly retryAfterMs: number | null,
    readonly reason: string | null,
  ) {
    super(429, action);
  }
}

export class LiquipediaTimeoutError extends Error {
  override name = "LiquipediaTimeoutError";
  constructor(readonly action: string) {
    super(`Liquipedia didn't answer ${action} in time`);
  }
}

const REASON_CHARS = 300;
const RATE_LIMIT_PAGE_BYTES = 16_384;

async function readPrefix(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader();

  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;

  try {
    while (bytes < maxBytes) {
      const { done, value } = await reader.read();

      if (done) break;
      const kept = value.subarray(0, maxBytes - bytes);
      bytes += kept.byteLength;
      text += decoder.decode(kept, { stream: true });
    }

    return text;
  } catch {
    return text;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function pageText(html: string): string {
  return html
    .replace(/<(style|script)\b[^>]*>[^<]*(?:<(?!\/\1)[^<]*)*<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hasReasonClass(attributes: string): boolean {
  const value = /(?:^|\s)class\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attributes);

  return (value?.[1] ?? value?.[2] ?? value?.[3] ?? "").split(/\s+/).includes("reason");
}

function rateLimitReason(page: string): string | null {
  const html = page.replace(/<!--[\s\S]*?-->/g, " ");
  const lowered = html.toLowerCase();

  for (const tag of html.matchAll(/<([a-z][a-z0-9]*)\b([^>]*)>/gi)) {
    const [opening, name = "", attributes = ""] = tag;

    if (!hasReasonClass(attributes)) continue;
    const start = tag.index + opening.length;
    const end = lowered.indexOf(`</${name.toLowerCase()}`, start);
    const text = pageText(html.slice(start, end === -1 ? undefined : end));

    if (text !== "") return text.slice(0, REASON_CHARS);
  }

  const text = pageText(html);

  return text === "" ? null : text.slice(0, REASON_CHARS);
}

async function failOnTimeout<T>(action: string, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new LiquipediaTimeoutError(action);
    }

    throw error;
  }
}

function parseRetryAfter(header: string | null, now: number): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  const ms = /^\d+$/.test(trimmed) ? Number(trimmed) * 1000 : Date.parse(trimmed) - now;

  return Number.isNaN(new Date(now + ms).getTime()) ? null : Math.max(0, ms);
}

export class LiquipediaApiError extends Error {
  override name = "LiquipediaApiError";
  constructor(
    readonly code: string,
    readonly info: string,
  ) {
    super(`Liquipedia API error ${code}: ${info}`);
  }
}

export class LiquipediaResponseError extends Error {
  override name = "LiquipediaResponseError";
  constructor(
    readonly action: string,
    readonly issues: z.core.$ZodIssue[],
  ) {
    super(`Unexpected Liquipedia response shape for ${action}`);
  }
}

export class LiquipediaBudgetSpentError extends Error {
  override name = "LiquipediaBudgetSpentError";
  constructor(readonly action: string) {
    super(`This sync run's Liquipedia budget is spent; ${action} waits for the next run`);
  }
}

const ApiErrorSchema = z.object({ error: z.object({ code: z.string(), info: z.string() }) });

const AllPagesSchema = z.object({
  query: z.object({ allpages: z.array(z.object({ title: z.string() })) }),
});

const RevisionsSchema = z.object({
  query: z.object({
    pages: z.array(
      z.object({
        title: z.string(),
        revisions: z
          .array(
            z.object({
              revid: z.number().optional(),
              timestamp: z.string().optional(),
              slots: z.object({ main: z.object({ content: z.string() }) }).optional(),
            }),
          )
          .optional(),
      }),
    ),
  }),
});

const ExpandTemplatesSchema = z.object({ expandtemplates: z.object({ wikitext: z.string() }) });

const ImageInfoSchema = z.object({
  query: z.object({
    pages: z.array(
      z.object({
        title: z.string(),
        imageinfo: z
          .array(z.object({ url: z.string(), thumburl: z.string().optional() }))
          .optional(),
      }),
    ),
  }),
});

export interface Revision {
  revid: number;
  timestamp: string;
}

export interface RunBudget {
  maxRequests: number;
  /** Epoch ms after which no request may start. */
  deadlineAt: number;
}

export interface LiquipediaClientOptions {
  fetch?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
  minGapMs?: number;
  timeoutMs?: number;
}

export type LiquipediaClient = ReturnType<typeof createLiquipediaClient>;

export type LiquipediaRun = ReturnType<LiquipediaClient["startRun"]>;

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];

  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));

  return out;
}

export function createLiquipediaClient(options: LiquipediaClientOptions = {}) {
  const doFetch = options.fetch ?? fetch;
  const wait = options.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = options.now ?? Date.now;
  const minGapMs = options.minGapMs ?? DEFAULT_MIN_GAP_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // Shared by every run in this isolate, so back-to-back runs stay paced too.
  let lastRequestAt = Number.NEGATIVE_INFINITY;

  async function request<S extends z.ZodType>(
    run: { budget: RunBudget; requests: number },
    schema: S,
    params: Record<string, string>,
  ): Promise<z.infer<S>> {
    const action = params.action ?? "unknown";
    const startAt = Math.max(now(), lastRequestAt + minGapMs);

    if (run.requests >= run.budget.maxRequests || startAt > run.budget.deadlineAt) {
      throw new LiquipediaBudgetSpentError(action);
    }

    if (startAt > now()) await wait(startAt - now());
    run.requests++;
    lastRequestAt = now();

    const url = `${LIQUIPEDIA_API}?${new URLSearchParams({ format: "json", formatversion: "2", ...params })}`;

    const res = await failOnTimeout(
      action,
      doFetch(url, {
        headers: { "User-Agent": LIQUIPEDIA_USER_AGENT, "Accept-Encoding": "gzip" },
        signal: AbortSignal.timeout(timeoutMs),
      }),
    );

    if (res.status === 429) {
      const retryAfter = res.headers.get("Retry-After");
      const html = await readPrefix(res, RATE_LIMIT_PAGE_BYTES);
      throw new LiquipediaRateLimitedError(
        action,
        retryAfter,
        parseRetryAfter(retryAfter, now()),
        rateLimitReason(html),
      );
    }

    if (!res.ok) throw new LiquipediaHttpError(res.status, action);

    const body: unknown = await failOnTimeout(action, res.json());
    const apiError = ApiErrorSchema.safeParse(body);

    if (apiError.success)
      throw new LiquipediaApiError(apiError.data.error.code, apiError.data.error.info);
    const parsed = schema.safeParse(body);

    if (!parsed.success) throw new LiquipediaResponseError(action, parsed.error.issues);

    return parsed.data;
  }

  function startRun(budget: RunBudget) {
    const run = { budget, requests: 0 };

    return {
      async listPages(prefix: string): Promise<string[]> {
        const body = await request(run, AllPagesSchema, {
          action: "query",
          list: "allpages",
          apprefix: prefix,
          aplimit: "200",
        });

        return body.query.allpages.map((p) => p.title);
      },

      async fetchRevisions(titles: string[]): Promise<Map<string, Revision>> {
        const out = new Map<string, Revision>();

        for (const batch of chunks(titles, TITLES_PER_QUERY)) {
          const body = await request(run, RevisionsSchema, {
            action: "query",
            prop: "revisions",
            rvprop: "ids|timestamp",
            titles: batch.join("|"),
          });

          for (const page of body.query.pages) {
            const rev = page.revisions?.[0];

            if (rev?.revid !== undefined && rev.timestamp !== undefined) {
              out.set(page.title, { revid: rev.revid, timestamp: rev.timestamp });
            }
          }
        }

        return out;
      },

      async fetchContents(titles: string[]): Promise<Map<string, string>> {
        const out = new Map<string, string>();

        for (const batch of chunks(titles, TITLES_PER_QUERY)) {
          const body = await request(run, RevisionsSchema, {
            action: "query",
            prop: "revisions",
            rvprop: "content",
            rvslots: "main",
            titles: batch.join("|"),
          });

          for (const page of body.query.pages) {
            const content = page.revisions?.[0]?.slots?.main.content;

            if (content !== undefined) out.set(page.title, content);
          }
        }

        return out;
      },

      async expandTemplates(text: string): Promise<string> {
        const body = await request(run, ExpandTemplatesSchema, {
          action: "expandtemplates",
          prop: "wikitext",
          text,
        });

        return body.expandtemplates.wikitext;
      },

      async imageUrls(files: string[], width: number): Promise<Map<string, string>> {
        const out = new Map<string, string>();

        for (const batch of chunks(files, TITLES_PER_QUERY)) {
          const body = await request(run, ImageInfoSchema, {
            action: "query",
            prop: "imageinfo",
            iiprop: "url",
            iiurlwidth: String(width),
            titles: batch.map((f) => `File:${f}`).join("|"),
          });

          for (const page of body.query.pages) {
            const info = page.imageinfo?.[0];

            if (info) out.set(page.title.replace(/^File:/, ""), info.thumburl ?? info.url);
          }
        }

        return out;
      },
    };
  }

  return { startRun };
}
