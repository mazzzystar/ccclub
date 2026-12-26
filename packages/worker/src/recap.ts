import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "./types.js";
import type { GroupMember, GroupRecord, UsageData } from "@ccclub/shared";
import { cachedPngResponse, hashCode, ogCacheUrl, renderToPng, sanitizeCode } from "./og-utils.js";
import { LATIN_TEXT } from "./og-cjk.js";
import { OPEN_CLUB_CODE } from "./open-club.js";
import { saveLang } from "./lang-cookie.js";
import { COPY } from "./recap-copy.js";
import type { Copy } from "./recap-copy.js";
import { LANG_VARY, askedLang, isLang, langFor } from "./recap-lang.js";
import type { Lang } from "./recap-lang.js";
import { buildGroupRecap, summarizeMember, yearPeriod } from "./recap-core.js";
import type { GroupRecap, MemberRecap, RecapPeriod } from "./recap-core.js";
import { artFor, groundPath } from "./recap-art.js";
import { GROUND, POSTER_W, PREVIEW_W, posterDraft, posterSvg, previewSvg } from "./recap-drawing.js";
import { lookByKey, lookOf, posterStrings } from "./recap-poster.js";
import type { Look } from "./recap-poster.js";
import { aloneScreen, groupStory, personStory } from "./recap-story.js";
import type { Story } from "./recap-story.js";
import { emptyPage, recapPage } from "./recap-view.js";
import { PRIVATE_CACHE_CONTROL, loadProfile, openHandle } from "./user-activity.js";

type Ctx = Context<{ Bindings: Env }>;

const app = new Hono<{ Bindings: Env }>();

const YEAR = yearPeriod(2026);
const FIRST_WEEKDAY = new Date(YEAR.startMs).getUTCDay();
const SITE = "https://ccclub.dev";

// ── Data ─────────────────────────────────────────────────────

/**
 * How long a group's recap is kept. A year's totals move by a fraction of a
 * percent a day, and a miss reads every member's whole history: 90 reads and
 * some 60 MB on the largest group. Pages and images are built from the same
 * entry, so the numbers on one always match the other.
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
  const key = `recap:v3:${period.id}:${code}`;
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

/**
 * A member's own recap, linked the way the board links to profiles: with the
 * group's code, which is what opens a private one.
 */
function personalRecapHref(member: GroupMember, code: string, lang: string | undefined): string {
  return `/u/${encodeURIComponent(member.slug || member.userId)}/${YEAR.id}?g=${code}${lang ? `&lang=${lang}` : ""}`;
}

interface LoadedRecap {
  recap: GroupRecap;
  /** Changes whenever the numbers or the names on an image might have. */
  version: string;
}

/** `linked` says whose names lead to their own recap, for a page that lists them. */
async function loadGroupRecap(
  c: Ctx,
  code: string,
  group: GroupRecord,
  linked: (userId: string) => boolean = () => false,
): Promise<LoadedRecap> {
  const { parts, computedAt } = await loadRecapParts(
    c.env, code, group.members, YEAR, Date.now(), (p) => c.executionCtx.waitUntil(p),
  );
  const lang = askedLang(c);
  // Names come from the group record on every request, never from the cache.
  const people = group.members.flatMap((member) => {
    const recap = parts[member.userId];
    if (!recap) return [];
    const joinedDay = Math.floor((Date.parse(member.joinedAt) - YEAR.startMs) / 86_400_000) || 0;
    return [{ userId: member.userId, name: member.displayName, href: linked(member.userId) ? personalRecapHref(member, code, lang) : undefined, joinedDay, recap }];
  });
  return {
    recap: buildGroupRecap(people, YEAR, computedAt),
    version: `${computedAt}:${group.name}:${people.map((m) => m.name).join("|")}`,
  };
}

/** A recap that has something to show, whoever it is of. */
interface OpenedRecap {
  lang: Lang;
  story: Story;
  title: string;
  version: string;
  /** Decides the images' look when no hour does: the member's id, or the group's code. */
  lookId: string;
  /** The page's address without its query. */
  path: string;
  /** The group a reader may join from here, with its invite code. */
  group: { code: string; name: string } | null;
  /** Whether the bare address is all it takes to open this page. */
  shareable: boolean;
  /** Whether the request's `?g=` was needed or used, and has to be carried on. */
  viaCode: string;
}

/** A recap that may be seen and has nothing to show. */
interface EmptyRecap {
  lang: Lang;
  empty: [string, string];
  viaCode: string;
}

type Opened = OpenedRecap | EmptyRecap | null;

/** The language follows from whose recap it is, so it is chosen in here unless `forced`. */
type Open = (c: Ctx, forced?: Lang) => Promise<Opened>;

async function openGroupRecap(c: Ctx, forced?: Lang): Promise<Opened> {
  const code = sanitizeCode(c.req.param("code") ?? "");
  const isOpenClub = code === OPEN_CLUB_CODE;
  const [group, publicUsers] = await Promise.all([
    code ? c.env.KV.get<GroupRecord>(`group:${code}`, "json") : null,
    isOpenClub ? c.env.KV.get<string[]>("public_users", "json") : null,
  ]);
  if (!group) return null;
  const lang = forced ?? langFor(c, group.name);
  const copy = COPY[lang];
  // The open club's code opens nobody's recap, so a private name there would lead to a 404.
  const linked = (userId: string) => !isOpenClub || (publicUsers?.includes(userId) ?? false);
  const { recap, version } = await loadGroupRecap(c, code, group, linked);
  if (recap.members.length === 0) return { lang, empty: [group.name, copy.empty.quietGroup], viaCode: "" };
  let story: Story;
  if (recap.members.length > 1) {
    story = groupStory(recap, group.name, copy);
  } else {
    story = personStory(recap, 0, group.name, copy);
    story.screens.push(aloneScreen(story, copy));
  }
  return {
    lang, story, version, title: group.name, path: `/g/${code}/${YEAR.id}`,
    // A group of one gets its only member's poster, in that member's look.
    lookId: recap.members.length > 1 ? code : recap.members[0].userId,
    group: { code, name: group.name }, shareable: true, viaCode: "",
  };
}

/**
 * The one way in to a personal recap, for the page and its images alike.
 * `openHandle` decides who may see it, as it does for the profile's own page
 * and image, so the two never disagree.
 *
 * Reached through a group, everything comes from that group's recap: first
 * places need the others, and a member's title has to be the one the group's
 * page gave them.
 */
async function openPersonRecap(c: Ctx, forced?: Lang): Promise<Opened> {
  const handle = c.req.param("handle") ?? "";
  const opened = await openHandle(c.env.KV, handle, c.req.query("g"));
  if (!opened) return null;
  const { userId, group, code, isPublic } = opened;
  // The handle that opened this page is the one sure to open its images too.
  const path = `/u/${encodeURIComponent(handle)}/${YEAR.id}`;

  if (group) {
    const name = group.members.find((member) => member.userId === userId)!.displayName;
    const lang = forced ?? langFor(c, name, group.name);
    const copy = COPY[lang];
    const { recap, version } = await loadGroupRecap(c, code, group);
    const i = recap.members.findIndex((member) => member.userId === userId);
    if (i < 0) return { lang, empty: [name, copy.empty.quietPerson], viaCode: code };
    return {
      lang, story: personStory(recap, i, group.name, copy), version, title: name, path, lookId: userId,
      group: { code, name: group.name }, shareable: isPublic, viaCode: code,
    };
  }

  const profile = await loadProfile(c.env.KV, userId);
  if (!profile) return null;
  const lang = forced ?? langFor(c, profile.displayName);
  const copy = COPY[lang];
  const summary = summarizeMember(profile.usage?.blocks ?? [], YEAR);
  if (!summary) return { lang, empty: [profile.displayName, copy.empty.quietPerson], viaCode: "" };
  const recap = buildGroupRecap([{ userId, name: profile.displayName, joinedDay: 0, recap: summary }], YEAR, Date.now());
  return {
    lang,
    story: personStory(recap, 0, "", copy),
    version: `${profile.usage?.lastSync || "0"}:${recap.elapsed}:${profile.displayName}`,
    title: profile.displayName, path, lookId: userId, group: null, shareable: isPublic, viaCode: "",
  };
}

// ── Responses ────────────────────────────────────────────────

/** The look a recap's images have, and whether `?c=` asked for one that is not its own. */
function lookFor(c: Ctx, opened: OpenedRecap): { look: Look; asked: string } {
  const own = lookOf(opened.lookId, opened.story.poster.hour);
  const look = lookByKey(c.req.query("c")) ?? own;
  return { look, asked: look === own ? "" : look.key };
}

function withQuery(path: string, viaCode: string, lang?: Lang, look?: string): string {
  const query = [viaCode && `g=${viaCode}`, lang && `lang=${lang}`, look && `c=${look}`].filter(Boolean).join("&");
  return query ? `${path}?${query}` : path;
}

/**
 * The version of the drawing: raise it whenever the drawing, a look or a
 * ground changes. It is part of every image's cache key, and of the image
 * addresses a page prints, so a browser that kept an image asks again after
 * a redesign instead of showing the old one for a day.
 */
const DRAWING = "6";

/** An image's address as a page prints it. The language is always named: see `respondImage`. */
function imageQuery(path: string, viaCode: string, lang: Lang, look: string): string {
  return `${withQuery(path, viaCode, lang, look)}&v=${DRAWING}`;
}

/** What the poster's code opens. A page that was not reached through a group must not name one. */
function qrOf(opened: OpenedRecap, copy: Copy): { url: string; caption: [string, string] } {
  return opened.group
    ? { url: `${SITE}/invite/${opened.group.code}`, caption: [copy.end.scanJoin, opened.group.name] }
    : { url: SITE, caption: [copy.end.scanSite, "ccclub.dev"] };
}

function respond(c: Ctx, opened: OpenedRecap | EmptyRecap) {
  const { lang, viaCode } = opened;
  const copy = COPY[lang];
  c.header("Vary", LANG_VARY);
  if ("empty" in opened) return c.html(emptyPage(...opened.empty, { lang, here: withQuery("", viaCode) || "?" }, copy));
  const { story, title, path, group } = opened;
  const { look, asked } = lookFor(c, opened);
  const { hour } = story.poster;
  return c.html(recapPage(story, {
    title: story.screens[0].hero.join(" "),
    description: `${story.poster.headline === title ? "" : `${story.poster.headline}: `}${story.poster.line}`,
    firstWeekday: FIRST_WEEKDAY,
    lang,
    here: withQuery("", viaCode, undefined, asked) || "?",
    posterPath: imageQuery(`${path}/poster.png`, viaCode, lang, asked),
    posterGround: GROUND,
    posterFrost: groundPath(look, "night"),
    posterDraft: posterDraft(story.poster, qrOf(opened, copy), `${copy.look[look.key]} · ${YEAR.id}`, FIRST_WEEKDAY, look),
    accent: look.tint,
    // Only a look that came from an hour can be explained by one.
    lookWhy: hour === null || asked ? "" : copy.lookWhy(copy.look[look.key], hour, story.roster !== undefined),
    previewUrl: SITE + imageQuery(`${path}/og.png`, viaCode, lang, asked),
    qrUrl: qrOf(opened, copy).url,
    joins: group?.name ?? "",
    shareUrl: opened.shareable ? SITE + path : undefined,
    owner: title,
  }, copy));
}

/**
 * The answer when there is nothing to see. It must not differ between a
 * private person and one who does not exist, so its language is chosen
 * without their name or their group's.
 */
function refuse(c: Ctx, what: "noGroup" | "noPerson") {
  const lang = langFor(c);
  c.header("Vary", LANG_VARY);
  return c.html(emptyPage(...COPY[lang].empty[what], { lang, here: new URL(c.req.url).search || "?" }, COPY[lang]), 404);
}

/** Both images, drawn in the page's language, or in English where no Chinese font can be had. */
async function respondImage(c: Ctx, open: Open, kind: "poster" | "og"): Promise<Response> {
  const opened = await open(c);
  if (!opened || "empty" in opened) return c.notFound();
  const { lang } = opened;
  const { look } = lookFor(c, opened);
  const key = `recap/v${DRAWING}/${kind}/${look.key}${opened.path}/${opened.viaCode || "-"}/${lang}/${hashCode(opened.version)}.png`;
  const response = await cachedPngResponse(ogCacheUrl(c.req.url, key), async () => {
    const drawIn = async (words: OpenedRecap, copy: Copy) => {
      const { poster } = words.story;
      const qr = qrOf(words, copy);
      const corner = `${copy.look[look.key]} · ${YEAR.id}`;
      const art = await artFor(look, kind === "poster" ? "night" : "night-wide", posterStrings(poster, [...qr.caption, corner]), c.env.ASSETS);
      return { poster, qr, corner, art };
    };
    let drawn = await drawIn(opened, COPY[lang]);
    if (lang === "zh" && drawn.art.text === LATIN_TEXT) drawn = await drawIn((await open(c, "en")) as OpenedRecap, COPY.en);
    const { poster, qr, corner, art } = drawn;
    return kind === "poster"
      ? renderToPng(posterSvg(poster, qr, corner, FIRST_WEEKDAY, art), art.text.fonts, POSTER_W)
      : renderToPng(previewSvg(poster, FIRST_WEEKDAY, art), art.text.fonts, PREVIEW_W);
  }, { maxAge: 3600, staleWhileRevalidate: 86_400, executionCtx: c.executionCtx });
  if (!askedLang(c)) {
    // The same address answers other people in the other language. Our pages
    // never use it, and not every cache in between heeds Vary.
    response.headers.set("Vary", LANG_VARY);
    response.headers.set("Cache-Control", "private, no-cache");
  }
  return response;
}

/**
 * The language switch. Nothing is read, so it says nothing about what is at
 * the address. It leads back there without a `?lang=`, which would overrule
 * the choice just made and go along with a shared address.
 */
async function switchLang(c: Ctx) {
  const { lang, at } = await c.req.parseBody();
  if (isLang(lang)) saveLang(c, lang);
  const back = new URL(c.req.url);
  back.searchParams.delete("lang");
  return c.redirect(`${back.pathname}${back.search}${at === "scan" ? "#scan" : ""}`, 303);
}

app.post("/g/:code/2026", switchLang);
app.post("/u/:handle/2026", switchLang);

app.get("/g/:code/2026", async (c) => {
  // The code in this address is the key to the group, as on the board.
  c.header("Referrer-Policy", "strict-origin");
  const opened = await openGroupRecap(c);
  return opened ? respond(c, opened) : refuse(c, "noGroup");
});

app.get("/u/:handle/2026", async (c) => {
  // Same headers as the profile page, for the same reasons.
  if (c.req.query("g")) c.header("Referrer-Policy", "strict-origin");
  const opened = await openPersonRecap(c);
  if (!opened) return refuse(c, "noPerson");
  if (c.req.query("g")) c.header("Cache-Control", PRIVATE_CACHE_CONTROL);
  return respond(c, opened);
});

for (const [file, kind] of [["og.png", "og"], ["poster.png", "poster"]] as const) {
  app.get(`/g/:code/2026/${file}`, (c) => respondImage(c, openGroupRecap, kind));
  app.get(`/u/:handle/2026/${file}`, async (c) => {
    const response = await respondImage(c, openPersonRecap, kind);
    if (response.ok && c.req.query("g")) response.headers.set("Cache-Control", PRIVATE_CACHE_CONTROL);
    return response;
  });
}

export { app as recapRoute };
