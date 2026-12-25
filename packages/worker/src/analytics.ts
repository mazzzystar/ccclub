import type { MiddlewareHandler } from "hono";
import type { Env } from "./types.js";
import { GUIDE_PAGES } from "./guides.js";
import { LANDING_LANGS } from "./landing-i18n.js";

/**
 * Anonymous counts of page views and API events, in Workers Analytics Engine.
 *
 * Never recorded: user ids, device tokens, names, handles, group codes, IP
 * addresses, URLs or paths, full referrers, full user agents, cookies, or any
 * identifier of a person or an install, hashed or not. A group code is the
 * only lock on a board, so a path is as private as a password here. Every
 * string written is one of a fixed set of words or matches a short, strict
 * pattern: the headers it comes from are whatever a client chose to send.
 *
 * ── Schema: dataset `ccclub_events` ─────────────────────────────────────────
 *
 * index1  event     page | init | join | group_create | leave | sync | usage
 *
 * Page views (index1 = 'page'), empty on every other event:
 * blob1   page      landing | guide | blog | invite | group | global | profile |
 *                   recap (a year under a group or a profile)
 * blob2   referrer  host, at most its last three labels; or
 *                   direct | internal | other
 * blob3   country   two characters from Cloudflare, or unknown
 * blob4   device    mobile | desktop | other
 * blob5   app       in-app browser: see IN_APP_BROWSERS, or none
 *
 * API events, empty on page views:
 * blob6   outcome   stored | unchanged | invalid (400) | unauthorized (401) |
 *                   outdated (409) | rejected (other 4xx) | error (5xx)
 * blob7   version   CLI version, e.g. 0.10.0       ┐
 * blob8   platform  darwin | linux | win32 | …     │ from X-Ccclub-Client;
 * blob9   node      Node major, e.g. 22            │ `unknown` when absent
 * blob10  command   the command that was run       │ or not recognised
 * blob11  mode      background | typed             ┘
 *
 * Positions are the only names the stored data has: append new fields, never
 * move or reuse one. `init`, `join`, `group_create` and `leave` are written
 * only when they succeed, where `unchanged` means the request had already been
 * done (a retried init, a join by a member). Uploads are written always.
 *
 * Every event is written, idle uploads included. At about 18,000 uploads and a
 * few hundred page views a day that is 0.55 million points a month, and 5.5
 * million at ten times the traffic, against the 10 million the paid plan
 * includes. Sampling would save nothing and blur the one question the uploads
 * are here to answer: how many clients of each version still report in.
 *
 * ── Queries ─────────────────────────────────────────────────────────────────
 *
 *   curl "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/analytics_engine/sql" \
 *     -H "Authorization: Bearer $TOKEN" --data-binary @query.sql
 *
 * The token needs Account | Account Analytics | Read. Rows are kept for three
 * months. Cloudflare may sample under load, so count with
 * SUM(_sample_interval), never COUNT(). Days are UTC.
 *
 * Syncs per day by version and platform:
 *   SELECT toStartOfDay(timestamp) AS day, blob7 AS version, blob8 AS platform,
 *          SUM(_sample_interval) AS syncs
 *   FROM ccclub_events
 *   WHERE index1 = 'sync' AND timestamp > NOW() - INTERVAL '14' DAY
 *   GROUP BY day, version, platform ORDER BY day DESC, syncs DESC
 *
 * Failed uploads by reason:
 *   SELECT toStartOfDay(timestamp) AS day, blob6 AS reason, blob7 AS version,
 *          SUM(_sample_interval) AS uploads
 *   FROM ccclub_events
 *   WHERE index1 IN ('sync', 'usage') AND blob6 NOT IN ('stored', 'unchanged')
 *     AND timestamp > NOW() - INTERVAL '30' DAY
 *   GROUP BY day, reason, version ORDER BY day DESC, uploads DESC
 *
 * Page views by type and referrer:
 *   SELECT blob1 AS page, blob2 AS referrer, SUM(_sample_interval) AS views
 *   FROM ccclub_events
 *   WHERE index1 = 'page' AND timestamp > NOW() - INTERVAL '30' DAY
 *   GROUP BY page, referrer ORDER BY views DESC LIMIT 100
 *
 * Invite page views against joins:
 *   SELECT toStartOfDay(timestamp) AS day,
 *          sumIf(_sample_interval, index1 = 'page' AND blob1 = 'invite') AS invite_views,
 *          sumIf(_sample_interval, index1 = 'join' AND blob6 = 'stored') AS joins
 *   FROM ccclub_events
 *   WHERE index1 IN ('page', 'join') AND timestamp > NOW() - INTERVAL '30' DAY
 *   GROUP BY day ORDER BY day DESC
 *
 * How uploads start, typed or in the background:
 *   SELECT blob10 AS command, blob11 AS mode, blob8 AS platform,
 *          SUM(_sample_interval) AS uploads
 *   FROM ccclub_events
 *   WHERE index1 IN ('sync', 'usage') AND timestamp > NOW() - INTERVAL '7' DAY
 *   GROUP BY command, mode, platform ORDER BY uploads DESC
 */

declare module "hono" {
  interface ContextVariableMap {
    /** Set by an API handler that succeeded without having anything to write. */
    unchanged?: boolean;
  }
}

/** API routes that are recorded, and whether their failures are too. */
const API_EVENTS: Record<string, { event: string; failures: boolean }> = {
  "/api/init": { event: "init", failures: false },
  "/api/join": { event: "join", failures: false },
  "/api/group/create": { event: "group_create", failures: false },
  "/api/leave": { event: "leave", failures: false },
  "/api/sync": { event: "sync", failures: true },
  "/api/usage": { event: "usage", failures: true },
};

const LANDING_PATHS = new Set(["/", ...LANDING_LANGS.map((lang) => `/${lang}`)]);
const GUIDE_PATHS = new Set(["/guides", ...GUIDE_PAGES.map((page) => `/${page.slug}`)]);

export function pageType(path: string): string | null {
  if (LANDING_PATHS.has(path)) return "landing";
  if (GUIDE_PATHS.has(path)) return "guide";
  if (path === "/blog" || path.startsWith("/blog/")) return "blog";
  if (path.startsWith("/invite/")) return "invite";
  if (/^\/[gu]\/[^/]+\/\d{4}$/.test(path)) return "recap";
  if (path.toLowerCase() === "/g/global") return "global";
  if (path.startsWith("/g/")) return "group";
  if (path.startsWith("/u/")) return "profile";
  return null;
}

/**
 * Browsers all claim to be Mozilla; scripts and most crawlers do not. The word
 * list catches crawlers and link previews that do. A crawler that hides is
 * counted as a visitor. (Cubot is a phone maker.)
 */
export function isBot(userAgent: string): boolean {
  return (
    !userAgent.startsWith("Mozilla/") ||
    /(?<!cu)bot|crawl|spider|slurp|preview|scan|monitor|headless|lighthouse|facebookexternalhit|python|curl|compatible;/i.test(userAgent)
  );
}

function deviceClass(userAgent: string): string {
  if (/Android|iPhone|iPad|iPod|Mobile|HarmonyOS|OpenHarmony/i.test(userAgent)) return "mobile";
  if (/Windows NT|Macintosh|X11|CrOS/.test(userAgent)) return "desktop";
  return "other";
}

/**
 * Chat and social apps that open links in a browser of their own, where nobody
 * can run the join command. WeCom also claims to be WeChat, so it goes first.
 */
const IN_APP_BROWSERS: [string, RegExp][] = [
  ["wecom", /wxwork/i],
  ["wechat", /MicroMessenger/i],
  ["qq", /\bQQ\//],
  ["dingtalk", /DingTalk/i],
  ["lark", /\b(Lark|Feishu)\b/i],
  ["line", /\bLine\//],
  ["x", /Twitter for/],
  ["meta", /\bFBA[NV]\b|Instagram/],
];

function inAppBrowser(userAgent: string): string {
  return IN_APP_BROWSERS.find(([, pattern]) => pattern.test(userAgent))?.[0] ?? "none";
}

const HOST_PATTERN = /^([a-z0-9-]{1,30}\.){1,2}[a-z][a-z0-9-]{1,20}$/;

/**
 * Which site a visitor came from. Only the last three labels are kept: enough
 * to tell sites apart, and it drops the per-recipient names that mail trackers
 * put in front. IP addresses and single-word intranet names become `other`.
 */
export function referrerHost(referrer: string | undefined, ownHost: string): string {
  if (!referrer) return "direct";
  let url: URL;
  try {
    url = new URL(referrer);
  } catch {
    return "other";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "other";
  if (url.hostname === ownHost) return "internal";
  const host = url.hostname.split(".").slice(-3).join(".");
  return HOST_PATTERN.test(host) ? host : "other";
}

const CLIENT_FIELDS: [string, RegExp][] = [
  ["version", /^\d{1,2}\.\d{1,3}\.\d{1,3}$/],
  ["platform", /^(darwin|linux|win32|android|freebsd|openbsd)$/],
  ["node", /^\d{1,2}$/],
  ["command", /^(rank|init|join|sync|profile|project|create|leave|activity|show-data|sources|statusline|doctor|uninstall|hook)$/],
  ["mode", /^(background|typed)$/],
];

/**
 * The CLI's `version=0.10.0; platform=darwin; node=22; command=sync; mode=typed`
 * as values in CLIENT_FIELDS order. Fields are checked one by one, so a client
 * newer than this list loses only the field that is new. CLIs up to 0.10.0 send
 * no header at all.
 */
export function parseClient(header: string | undefined): string[] {
  const sent = new Map<string, string>();
  if (header && header.length <= 200) {
    for (const part of header.split(";")) {
      const [name, value] = part.trim().split("=");
      sent.set(name, value ?? "");
    }
  }
  return CLIENT_FIELDS.map(([name, pattern]) => {
    const value = sent.get(name) ?? "";
    return pattern.test(value) ? value : "unknown";
  });
}

function outcome(status: number, unchanged: boolean): string {
  if (status < 400) return unchanged ? "unchanged" : "stored";
  if (status === 400) return "invalid";
  if (status === 401) return "unauthorized";
  if (status === 409) return "outdated";
  return status < 500 ? "rejected" : "error";
}

const NO_PAGE = ["", "", "", "", ""];

/**
 * Counts a request once its response is ready. The binding is optional, so
 * tests, local runs and a deploy without the dataset work the same, and
 * nothing that goes wrong in here may reach the response.
 */
export const recordEvents: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  await next();
  try {
    const events = c.env.EVENTS;
    if (!events) return;
    const { method, path } = c.req;
    const { status, headers } = c.res;

    if (method === "POST" && Object.hasOwn(API_EVENTS, path)) {
      const { event, failures } = API_EVENTS[path];
      if (status !== 200 && !failures) return;
      events.writeDataPoint({
        indexes: [event],
        blobs: [
          ...NO_PAGE,
          outcome(status, c.get("unchanged") === true),
          ...parseClient(c.req.header("X-Ccclub-Client")),
        ],
      });
      return;
    }

    if (method !== "GET" || status !== 200) return;
    const page = pageType(path);
    const userAgent = c.req.header("User-Agent") ?? "";
    // The same prefixes serve images and scripts; only documents are views.
    if (!page || !headers.get("Content-Type")?.startsWith("text/html") || isBot(userAgent)) return;
    const country = (c.req.raw.cf as IncomingRequestCfProperties | undefined)?.country ?? "";
    events.writeDataPoint({
      indexes: ["page"],
      blobs: [
        page,
        referrerHost(c.req.header("Referer"), new URL(c.req.url).hostname),
        /^[A-Z][A-Z0-9]$/.test(country) ? country : "unknown",
        deviceClass(userAgent),
        inAppBrowser(userAgent),
      ],
    });
  } catch {
    // A lost count is not worth a failed request.
  }
};
