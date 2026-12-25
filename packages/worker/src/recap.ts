import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "./types.js";
import type { GroupMember, GroupRecord, UsageData } from "@ccclub/shared";
import { cachedPngResponse, hashCode, ogCacheUrl, renderToPng, safeHttpsUrl, sanitizeCode } from "./og-utils.js";
import { ogTextFor } from "./og-cjk.js";
import { buildGroupRecap, summarizeMember, yearPeriod } from "./recap-core.js";
import type { GroupRecap, MemberRecap, RecapPeriod } from "./recap-core.js";
import { emptyPage, groupOgSvg, memberOgSvg, ogStrings, recapPage } from "./recap-view.js";
import { OPEN_CLUB_CODE } from "./open-club.js";
import { PRIVATE_CACHE_CONTROL, fetchAvatarDataUri, openProfile, profileNotFoundHTML } from "./user-activity.js";
import type { OpenedProfile } from "./user-activity.js";

type Ctx = Context<{ Bindings: Env }>;

const app = new Hono<{ Bindings: Env }>();

const YEAR = yearPeriod(2026);

// ── Group ────────────────────────────────────────────────────

/**
 * How long a group's recap is kept. A year's totals move by a fraction of a
 * percent a day, and a miss reads every member's whole history: 90 reads and
 * some 60 MB on the largest group. The page and the image are built from the
 * same entry, so the numbers on one always match the other.
 */
export const RECAP_CACHE_TTL_S = 12 * 3600;

/**
 * Members read at a time. Histories run to several megabytes each once parsed
 * and a Worker has 128 MB, so each is reduced to its summary and let go
 * before the next one is fetched in its place.
 */
const READ_CONCURRENCY = 4;

interface RecapCache {
  computedAt: number;
  /** By userId; null for a member with nothing in the period. */
  parts: Record<string, MemberRecap | null>;
}

/** Members' summaries, reading only those the cache does not have. */
export async function loadRecapParts(
  env: Env,
  code: string,
  members: GroupMember[],
  period: RecapPeriod,
  now: number,
  waitUntil: (p: Promise<unknown>) => void,
): Promise<RecapCache> {
  const key = `recap:v1:${period.id}:${code}`;
  const cached = await env.KV.get<RecapCache>(key, "json");
  const missing = members.filter((member) => cached?.parts[member.userId] === undefined);
  if (cached && missing.length === 0) return cached;

  const parts: RecapCache["parts"] = { ...cached?.parts };
  const queue = missing.map((member) => member.userId);
  await Promise.all(Array.from({ length: READ_CONCURRENCY }, async () => {
    for (let userId = queue.pop(); userId; userId = queue.pop()) {
      const usage = await env.KV.get<UsageData>(`usage:${userId}`, "json");
      parts[userId] = summarizeMember(usage?.blocks ?? [], period);
    }
  }));
  // Someone joining only adds their own part, and must not renew everybody else's.
  const entry: RecapCache = { computedAt: cached?.computedAt ?? now, parts };
  const age = Math.floor((now - entry.computedAt) / 1000);
  waitUntil(env.KV.put(key, JSON.stringify(entry), { expirationTtl: Math.max(60, RECAP_CACHE_TTL_S - age) }));
  return entry;
}

interface LoadedGroup {
  code: string;
  group: GroupRecord;
  recap: GroupRecap;
  computedAt: number;
}

/**
 * A member's own recap, linked the way the board links to profiles: with the
 * group's code, which is what opens a private one. The open club's code opens
 * nobody's, so names there lead nowhere.
 */
function personalRecapHref(member: GroupMember, code: string): string | undefined {
  if (code === OPEN_CLUB_CODE) return undefined;
  return `/u/${encodeURIComponent(member.slug || member.userId)}/${YEAR.id}?g=${code}`;
}

async function loadGroup(c: Ctx): Promise<LoadedGroup | null> {
  const code = sanitizeCode(c.req.param("code") ?? "");
  const group = code ? await c.env.KV.get<GroupRecord>(`group:${code}`, "json") : null;
  if (!group) return null;
  const { parts, computedAt } = await loadRecapParts(
    c.env, code, group.members, YEAR, Date.now(), (p) => c.executionCtx.waitUntil(p),
  );
  // Names come from the group record on every request, never from the cache.
  const people = group.members.flatMap((member) => {
    const recap = parts[member.userId];
    return recap ? [{ name: member.displayName, href: personalRecapHref(member, code), recap }] : [];
  });
  return { code, group, recap: buildGroupRecap(people, YEAR, computedAt), computedAt };
}

app.get("/g/:code/2026", async (c) => {
  // The code in this address is the key to the group, as on the board.
  c.header("Referrer-Policy", "strict-origin");
  const loaded = await loadGroup(c);
  if (!loaded) return c.html(emptyPage("No such group", "Check the code in the address.", YEAR.id), 404);
  const { code, group, recap } = loaded;
  if (recap.members.length === 0) {
    return c.html(emptyPage(group.name, "Nobody here has synced any activity from this year.", YEAR.id));
  }
  const url = `https://ccclub.dev/g/${code}/${YEAR.id}`;
  return c.html(recapPage(recap, {
    title: group.name,
    url,
    imageUrl: `${url}/og.png`,
    linkNote: "The link opens this group to anyone who has it. The image and the lines above it do not need it.",
    personal: false,
  }));
});

app.get("/g/:code/2026/og.png", async (c) => {
  const loaded = await loadGroup(c);
  if (!loaded || loaded.recap.members.length === 0) return c.notFound();
  const { code, group, recap, computedAt } = loaded;
  const version = hashCode(`${computedAt}:${group.name}:${recap.members.map((m) => m.name).join("|")}`);
  return cachedPngResponse(ogCacheUrl(c.req.url, `recap/v1/g/${code}/${YEAR.id}/${version}.png`), async () => {
    const text = await ogTextFor(ogStrings(recap, group.name), c.env.ASSETS);
    const svg = recap.members.length === 1
      ? memberOgSvg(recap, group.name, null, text)
      : groupOgSvg(recap, group.name, text);
    return renderToPng(svg, text.fonts);
  }, { maxAge: 3600, staleWhileRevalidate: 86_400, executionCtx: c.executionCtx });
});

// ── Person ───────────────────────────────────────────────────

/**
 * The one way in to a personal recap, for the page and the image alike.
 * `openProfile` decides who may see it, and both answer a refusal the way the
 * profile's own page and image do, so the two never disagree about a handle.
 */
async function openPerson(c: Ctx): Promise<(OpenedProfile & { recap: GroupRecap }) | null> {
  const opened = await openProfile(c.env.KV, c.req.param("handle") ?? "", c.req.query("g"));
  if (!opened) return null;
  const { profile } = opened;
  const summary = summarizeMember(profile.usage?.blocks ?? [], YEAR);
  const people = summary ? [{ name: profile.displayName, recap: summary }] : [];
  return { ...opened, recap: buildGroupRecap(people, YEAR, Date.now()) };
}

app.get("/u/:handle/2026", async (c) => {
  // Same headers as the profile page, for the same reasons.
  if (c.req.query("g")) c.header("Referrer-Policy", "strict-origin");
  const opened = await openPerson(c);
  if (!opened) return c.html(profileNotFoundHTML(), 404);
  const { profile, code, recap } = opened;
  if (code) c.header("Cache-Control", PRIVATE_CACHE_CONTROL);
  if (recap.members.length === 0) {
    return c.html(emptyPage(profile.displayName, "No activity from this year has been synced.", YEAR.id));
  }
  // The handle that opened this page is the one sure to open its image too.
  const url = `https://ccclub.dev/u/${encodeURIComponent(c.req.param("handle"))}/${YEAR.id}`;
  return c.html(recapPage(recap, {
    title: profile.displayName,
    url: code ? undefined : url,
    imageUrl: `${url}/og.png${code ? `?g=${code}` : ""}`,
    avatarUrl: safeHttpsUrl(profile.avatar),
    personal: true,
  }));
});

app.get("/u/:handle/2026/og.png", async (c) => {
  const opened = await openPerson(c);
  if (!opened || opened.recap.members.length === 0) return c.notFound();
  const { profile, code, recap } = opened;
  const version = hashCode(`${profile.usage?.lastSync || "0"}:${recap.elapsed}:${profile.displayName}:${profile.avatar}`);
  const response = await cachedPngResponse(ogCacheUrl(c.req.url, `recap/v1/u/${profile.userId}/${YEAR.id}/${version}.png`), async () => {
    const [text, avatar] = await Promise.all([
      ogTextFor([profile.displayName], c.env.ASSETS),
      profile.avatar ? fetchAvatarDataUri(profile.avatar) : null,
    ]);
    return renderToPng(memberOgSvg(recap, profile.displayName, avatar, text), text.fonts);
  }, { maxAge: 3600, staleWhileRevalidate: 86_400, executionCtx: c.executionCtx });
  if (code) response.headers.set("Cache-Control", PRIVATE_CACHE_CONTROL);
  return response;
});

export { app as recapRoute };
