// "Recap for a period": what a stretch of the calendar looked like for one
// member and for a group. The calendar year is the only period wired up; the
// aggregation takes any range of whole days, so a shorter recap can reuse it.
//
// Pure: no routes, no KV, no rendering, so tests can load it directly.
import { activityLevelFor, computeActivityStats, isRankedSource } from "@ccclub/shared";
import type { AgentSource, UsageBlock } from "@ccclub/shared";
import { aggregateDays } from "./activity-core.js";
import { castMemberVotes, noteMemberBlock } from "./week-winners.js";
import type { MemberWeek, WeekTally } from "./week-winners.js";

const DAY_MS = 86_400_000;

/** A range of whole calendar days. Both ends are local dates written as UTC midnights. */
export interface RecapPeriod {
  id: string;
  startMs: number;
  /** Exclusive. */
  endMs: number;
}

export function yearPeriod(year: number): RecapPeriod {
  return { id: String(year), startMs: Date.UTC(year, 0, 1), endMs: Date.UTC(year + 1, 0, 1) };
}

export function periodDays(period: RecapPeriod): number {
  return Math.round((period.endMs - period.startMs) / DAY_MS);
}

/** The calendar months a period touches, as day ranges within it. `month` is 0 to 11. */
export function periodMonths(period: RecapPeriod): Array<{ month: number; from: number; to: number }> {
  const months = [];
  let ms = period.startMs;
  while (ms < period.endMs) {
    const date = new Date(ms);
    const next = Math.min(period.endMs, Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
    months.push({ month: date.getUTCMonth(), from: (ms - period.startMs) / DAY_MS, to: (next - period.startMs) / DAY_MS });
    ms = next;
  }
  return months;
}

// ── Whose midnight ───────────────────────────────────────────

const QUIET_HOURS = 6;
/** Local hour the quietest six hours are taken to begin at. */
const QUIET_START_LOCAL = 2;
/** Below this many distinct active hours there is no daily rhythm to read. */
const MIN_ACTIVE_HOURS = 48;

/** For each UTC hour, on how many days something happened in it. */
export function activeDaysByUtcHour(blockTimes: number[]): number[] {
  const seen = new Set<number>();
  for (const ms of blockTimes) seen.add(Math.floor(ms / 3_600_000));
  const byHour = new Array<number>(24).fill(0);
  for (const hour of seen) byHour[hour % 24]++;
  return byHour;
}

export function hasRhythm(byHour: number[]): boolean {
  return byHour.reduce((sum, n) => sum + n, 0) >= MIN_ACTIVE_HOURS;
}

/**
 * A member's offset from UTC in minutes, read from when they are usually idle.
 *
 * A recap is one page and one image that a whole group passes around, so it
 * cannot count days in the viewer's timezone the way the live pages do: the
 * same person's streak would change with who opened the link. Counting
 * everybody in UTC is stable but cuts an American afternoon in two, which
 * turns one day of work into two active days. The stored blocks do not say
 * where a member lives, but they do say when that member sleeps, and that is
 * enough to put midnight in the right place to within an hour or two.
 */
export function dayOffsetMinutes(blockTimes: number[]): number {
  const byHour = activeDaysByUtcHour(blockTimes);
  if (!hasRhythm(byHour)) return 0;

  const windows = byHour.map((_, start) => {
    let sum = 0;
    for (let i = 0; i < QUIET_HOURS; i++) sum += byHour[(start + i) % 24];
    return sum;
  });
  // Someone who keeps short days has many equally empty windows; the middle of
  // the longest stretch of them is the middle of their night.
  const least = Math.min(...windows);
  let best = { start: 0, length: 0 };
  for (let start = 0; start < 24; start++) {
    let length = 0;
    while (length < 24 && windows[(start + length) % 24] === least) length++;
    if (length > best.length) best = { start, length };
  }
  const quietStartUtc = best.start + Math.floor((best.length - 1) / 2);
  const hours = (((QUIET_START_LOCAL - quietStartUtc) % 24) + 24) % 24;
  return (hours > 13 ? hours - 24 : hours) * 60;
}

// ── One member ───────────────────────────────────────────────

/** Models kept per member, by days used. Hardly anybody tries more. */
const KEPT_MODELS = 60;

export interface ModelUse {
  name: string;
  days: number;
  /** Day index of the first use. */
  first: number;
  /** Days used in each month of the period. */
  months: number[];
}

/** Everything a recap needs from one member's history: three or four kilobytes. */
export interface MemberRecap {
  activeDays: number;
  /** First and last active day, as day indexes within the period. */
  firstDay: number;
  lastDay: number;
  /** The day with the most tokens. */
  peakDay: number;
  peakTokens: number;
  tokens: number;
  costUSD: number;
  turns: number;
  /** By days as the day's main agent, then by days touched. */
  agents: Array<{ source: AgentSource; mainDays: number; daysUsed: number }>;
  /** One character per day of the period: "." idle, else a base-36 index into `agents`. */
  dayAgents: string;
  /** One character per day: the shared activity level (0–12) in base 36. */
  dayLevels: string;
  /** Cost of each day in cents. */
  dayCents: number[];
  /** Offset from UTC, in hours, that days are counted by. */
  offset: number;
  /** For each UTC hour, on how many days this member was active in it. */
  utcHours: number[];
  /** Model ids without their date suffix, by days used. */
  models: ModelUse[];
  modelCount: number;
}

function hasUsage(block: UsageBlock): boolean {
  return block.entryCount > 0 || block.totalTokens > 0 || block.costUSD > 0;
}

/** Null when the member has nothing in the period. */
export function summarizeMember(blocks: UsageBlock[], period: RecapPeriod): MemberRecap | null {
  // A day of slack on both sides, because the offset is not known yet.
  const nearby: Array<{ block: UsageBlock; ms: number }> = [];
  for (const block of blocks) {
    if (!isRankedSource(block.source) || !hasUsage(block)) continue;
    const ms = Date.parse(block.blockStart);
    if (ms >= period.startMs - DAY_MS && ms < period.endMs + DAY_MS) nearby.push({ block, ms });
  }
  const tz = dayOffsetMinutes(nearby.map((entry) => entry.ms));
  const inPeriod = nearby.filter(({ ms }) => {
    const local = ms + tz * 60_000;
    return local >= period.startMs && local < period.endMs;
  });
  if (inPeriod.length === 0) return null;

  const days = aggregateDays(inPeriod.map((entry) => entry.block), tz);
  const dayIndex = (key: string) => (Date.parse(`${key}T00:00:00Z`) - period.startMs) / DAY_MS;
  const stats = computeActivityStats(days, "");

  const bySource: MemberWeek = new Map();
  const daysUsed = new Map<AgentSource, Set<number>>();
  const modelDays = new Map<string, Set<number>>();
  const helperDays = new Map<string, Set<number>>();
  const chosenDays = new Set<number>();
  for (const { block, ms } of inPeriod) {
    const day = Math.floor((ms + tz * 60_000 - period.startMs) / DAY_MS);
    const source = block.source ?? "claude";
    noteMemberBlock(bySource, day, source, block.costUSD, block.totalTokens);
    addTo(daysUsed, source, day);
    for (const model of block.models ?? []) {
      const name = modelName(model);
      if (!name) continue;
      // Claude Code calls Haiku by itself for small jobs all day long.
      if (source === "claude" && name.startsWith("claude-haiku")) {
        addTo(helperDays, name, day);
        continue;
      }
      if (source === "claude") chosenDays.add(day);
      addTo(modelDays, name, day);
    }
  }

  // So Haiku counts only on days no other model did the work, or it would be
  // the main model of people who never chose it.
  for (const [name, used] of helperDays) {
    for (const day of used) if (!chosenDays.has(day)) addTo(modelDays, name, day);
  }

  // The day's agent is the vote this member casts in the week row, so the
  // recap and the dashboard cannot disagree about what a day was spent in.
  const votes: WeekTally = new Map();
  castMemberVotes(votes, bySource);
  const mainOf = new Map<number, AgentSource>();
  const mainDays = new Map<AgentSource, number>();
  for (const [day, standings] of votes) {
    const source = [...standings.keys()][0];
    mainOf.set(day, source);
    mainDays.set(source, (mainDays.get(source) ?? 0) + 1);
  }
  const agents = [...daysUsed]
    .map(([source, used]) => ({ source, mainDays: mainDays.get(source) ?? 0, daysUsed: used.size }))
    .sort((a, b) => b.mainDays - a.mainDays || b.daysUsed - a.daysUsed || a.source.localeCompare(b.source));

  const total = periodDays(period);
  const dayAgents = new Array<string>(total).fill(".");
  const dayLevels = new Array<string>(total).fill("0");
  const dayCents = new Array<number>(total).fill(0);
  let turns = 0;
  for (const day of days.values()) {
    const index = dayIndex(day.d);
    dayAgents[index] = agents.findIndex((agent) => agent.source === mainOf.get(index)).toString(36);
    dayLevels[index] = activityLevelFor(day.tokens).toString(36);
    dayCents[index] = Math.round(day.cost * 100);
    turns += day.chats;
  }
  const active = [...mainOf.keys()];
  const models = [...modelDays].sort(([a, x], [b, y]) => y.size - x.size || a.localeCompare(b));
  const months = periodMonths(period);

  return {
    activeDays: stats.activeDays,
    firstDay: Math.min(...active),
    lastDay: Math.max(...active),
    peakDay: stats.peakDay ? dayIndex(stats.peakDay) : Math.min(...active),
    peakTokens: stats.peakDayTokens,
    tokens: stats.totalTokens,
    costUSD: stats.totalCost,
    turns,
    agents,
    dayAgents: dayAgents.join(""),
    dayLevels: dayLevels.join(""),
    dayCents,
    offset: tz / 60,
    utcHours: activeDaysByUtcHour(inPeriod.map((entry) => entry.ms)),
    models: models.slice(0, KEPT_MODELS).map(([name, used]) => ({
      name,
      days: used.size,
      first: Math.min(...used),
      months: months.map(({ from, to }) => [...used].filter((day) => day >= from && day < to).length),
    })),
    modelCount: models.length,
  };
}

function addTo<K>(map: Map<K, Set<number>>, key: K, value: number): void {
  const set = map.get(key);
  if (set) set.add(value);
  else map.set(key, new Set([value]));
}

/** The longest unbroken stretch of days that pass `test`; the first of them when several are equal. */
export function longestStretch(days: number, test: (day: number) => boolean): { from: number; length: number } {
  let best = { from: 0, length: 0 };
  let length = 0;
  for (let day = 0; day < days; day++) {
    length = test(day) ? length + 1 : 0;
    if (length > best.length) best = { from: day - length + 1, length };
  }
  return best;
}

export function isActive(recap: MemberRecap, day: number): boolean {
  return (recap.dayAgents[day] ?? ".") !== ".";
}

export function longestStreak(recap: MemberRecap): { from: number; length: number } {
  return longestStretch(recap.dayAgents.length, (day) => isActive(recap, day));
}

/** Names in the model field that are no model, or that nobody picks: Codex's reviewer runs by itself. */
const NOT_A_MODEL = /^(<.*|unknown|default|auto|app-owned|codex-auto-review)$/;
/** How a model was run, not which one it was: effort, speed, price and context size. */
const VARIANT = /-(thinking|fast|free|low|medium|high|xhigh|\d+k|1m)$/;

/**
 * One name for one model. The same one arrives under provider paths, tags,
 * release dates and effort suffixes, and counting those apart would tell
 * somebody who tried twenty models that they had tried eighty. "" when it is
 * not a model at all.
 */
export function modelName(id: string): string {
  let name = id.toLowerCase().replace(/\[.*?\]/g, "").trim().split("/").pop()!
    .replace(/@\d+k$/, "").replace(/[-@]20\d{2}-?\d{2}-?\d{2}$/, "").replace(/^fw-/, "");
  while (VARIANT.test(name)) name = name.replace(VARIANT, "");
  if (name.startsWith("claude-")) name = name.replace(/\./g, "-");
  return NOT_A_MODEL.test(name) ? "" : name.slice(0, 40);
}

/** The agent of a member's day, or null when they were idle. */
export function agentOnDay(recap: MemberRecap, day: number): AgentSource | null {
  const code = recap.dayAgents[day];
  return code === "." || code === undefined ? null : recap.agents[parseInt(code, 36)].source;
}

// ── A group ──────────────────────────────────────────────────

export interface RecapMember {
  userId: string;
  name: string;
  /** Where the name leads on a group's page; absent where it leads nowhere. */
  href?: string;
  /** Day index of joining the group; 0 or less when that was before the period. */
  joinedDay: number;
  recap: MemberRecap;
}

/** A month's days shared out, among agents or, as strings, among models. */
export interface MonthMix<T extends string = AgentSource> {
  month: number;
  /** Days in the month. */
  span: number;
  /** Member-days in the month. */
  total: number;
  /** Largest first. */
  shares: Array<{ source: T; days: number }>;
}

export interface GroupRecap {
  period: RecapPeriod;
  /** Days of the period that have begun. */
  elapsed: number;
  /** Members with activity, most active days first. */
  members: RecapMember[];
  memberDays: number;
  /** For each day, how many members were active. */
  dayCounts: number[];
  /** Days on which at least one member was active. */
  coveredDays: number;
  tokens: number;
  costUSD: number;
  mix: MonthMix[];
  /** In the order of `members`. */
  standings: Standing[];
  /** For each member, the models they were first onto. */
  firsts: FirstUse[][];
  /** The group's shared offset from UTC in hours, or null when too few members have a rhythm to read. */
  clock: number | null;
  /** In the order of `members`; everybody has exactly one. */
  titles: Title[];
}

export function buildGroupRecap(people: RecapMember[], period: RecapPeriod, nowMs: number): GroupRecap {
  const members = [...people].sort((a, b) =>
    b.recap.activeDays - a.recap.activeDays || b.recap.tokens - a.recap.tokens || a.name.localeCompare(b.name));
  const total = periodDays(period);
  // Somewhere it is already tomorrow: a member's own last day may be a day
  // ahead of UTC, and no one can have coded on more days than have begun.
  const today = Math.floor((nowMs - period.startMs) / DAY_MS);
  const elapsed = Math.max(0, Math.min(total, Math.max(today, ...members.map((m) => m.recap.lastDay)) + 1));
  const sum = (pick: (recap: MemberRecap) => number) => members.reduce((acc, m) => acc + pick(m.recap), 0);
  const dayCounts = Array.from({ length: total }, (_, day) => members.filter((m) => isActive(m.recap, day)).length);
  const recaps = members.map((m) => m.recap);
  const standings = standingsOf(members, period, nowMs);
  const clock = sharedClock(recaps);
  const firsts = firstUses(recaps);

  return {
    period,
    elapsed,
    members,
    memberDays: sum((r) => r.activeDays),
    dayCounts,
    coveredDays: dayCounts.filter((count) => count > 0).length,
    tokens: sum((r) => r.tokens),
    costUSD: sum((r) => r.costUSD),
    mix: monthlyMix(recaps, period),
    standings,
    firsts,
    clock,
    titles: pickTitles(members, standings, firsts, clock, period, elapsed),
  };
}

// ── First place ──────────────────────────────────────────────

export interface Standing {
  /** Days this member had the highest cost in the group. */
  firstDays: number[];
  firstWeeks: number;
  /** Best place on a day that had company, and the first day it was reached. */
  best: { rank: number; day: number; field: number } | null;
  /** The day second place came closest to first. */
  miss: { day: number; cents: number } | null;
}

/** How long after a day ends in UTC it has ended for everybody. */
const LAST_ZONE_MS = 12 * 3_600_000;
const WEEK = 7;

/**
 * Who led the group on which days, by cost, like the board.
 *
 * A day needs two active members to have a first place. It counts only once
 * it is over everywhere, and only for people who had joined by then: histories
 * reach back to before the group existed, and nobody led a board that was not
 * there. An exact tie at the top counts for everyone in it. Weeks run Monday
 * to Sunday; one cut in two by New Year has no winner, since half its days are
 * not in the record.
 */
export function standingsOf(members: RecapMember[], period: RecapPeriod, nowMs: number): Standing[] {
  const standings = members.map((): Standing => ({ firstDays: [], firstWeeks: 0, best: null, miss: null }));
  const settled = Math.min(periodDays(period), Math.floor((nowMs - LAST_ZONE_MS - period.startMs) / DAY_MS));
  const present = (index: number, day: number) => members[index].joinedDay <= day && isActive(members[index].recap, day);

  for (let day = 0; day < settled; day++) {
    const field = members.map((_, i) => i).filter((i) => present(i, day));
    const cents = (i: number) => members[i].recap.dayCents[day];
    const top = Math.max(0, ...field.map(cents));
    if (field.length < 2 || top === 0) continue;
    for (const i of field) {
      const rank = 1 + field.filter((other) => cents(other) > cents(i)).length;
      const standing = standings[i];
      if (rank === 1) standing.firstDays.push(day);
      if (!standing.best || rank < standing.best.rank) standing.best = { rank, day, field: field.length };
      const gap = top - cents(i);
      if (rank === 2 && (!standing.miss || gap < standing.miss.cents)) standing.miss = { day, cents: gap };
    }
  }

  const monday = (8 - new Date(period.startMs).getUTCDay()) % WEEK;
  for (let start = monday; start + WEEK <= settled; start += WEEK) {
    const days = Array.from({ length: WEEK }, (_, i) => start + i);
    const totals = members.map((member, i) =>
      days.reduce((sum, day) => sum + (present(i, day) ? member.recap.dayCents[day] : 0), 0));
    const top = Math.max(0, ...totals);
    if (top === 0 || members.filter((_, i) => days.some((day) => present(i, day))).length < 2) continue;
    totals.forEach((total, i) => { if (total === top) standings[i].firstWeeks++; });
  }
  return standings;
}

/** The longest run of consecutive days in first place. */
export function longestReign(standing: Standing, period: RecapPeriod): { from: number; length: number } {
  const first = new Set(standing.firstDays);
  return longestStretch(periodDays(period), (day) => first.has(day));
}

/**
 * The members with the highest score, or none when more than two are level,
 * which is no distinction. Null scores are not in the running.
 */
export function leaders(scores: Array<number | null>): number[] {
  const top = Math.max(...scores.map((score) => score ?? 0));
  const winners = scores.flatMap((score, i) => (top > 0 && score === top ? [i] : []));
  return winners.length > 2 ? [] : winners;
}

// ── New models ───────────────────────────────────────────────

export interface FirstUse {
  name: string;
  day: number;
  /** How many members have used the model by now. */
  users: number;
}

/** A model fewer members than this ever used was not picked up by the group. */
const MIN_FOLLOWERS = 3;
const SMALL_GROUP = 5;
/** A member's first days on record show what they already used, not what they took up. */
const SETTLING_DAYS = 7;
const MIN_FIRSTS = 2;

/**
 * Who was first onto each model that the group went on to use, everybody level
 * on that day included.
 */
export function firstUses(recaps: MemberRecap[]): FirstUse[][] {
  const firsts = recaps.map((): FirstUse[] => []);
  const uses = new Map<string, Array<{ i: number; day: number }>>();
  recaps.forEach((recap, i) => {
    for (const { name, first } of recap.models) uses.set(name, [...(uses.get(name) ?? []), { i, day: first }]);
  });
  for (const [name, users] of uses) {
    if (users.length < (recaps.length < SMALL_GROUP ? 2 : MIN_FOLLOWERS)) continue;
    const day = Math.min(...users.map((use) => use.day));
    for (const use of users) {
      if (use.day === day && day >= recaps[use.i].firstDay + SETTLING_DAYS) firsts[use.i].push({ name, day, users: users.length });
    }
  }
  return firsts;
}

/** The members who were first onto the most models, by `leaders`' rule, if that was more than one. */
export function pioneers(firsts: FirstUse[][]): number[] {
  return leaders(firsts.map((own) => (own.length >= MIN_FIRSTS ? own.length : null)));
}

// ── What time it was ─────────────────────────────────────────

/**
 * Whether the hours have a night in them. Someone whose agents run around the
 * clock is as active at four in the morning as at four in the afternoon, and
 * that says nothing about when they are up.
 */
function keepsHours(byHour: number[]): boolean {
  if (!hasRhythm(byHour)) return false;
  const windows = byHour.map((_, start) => {
    let sum = 0;
    for (let i = 0; i < QUIET_HOURS; i++) sum += byHour[(start + i) % 24];
    return sum;
  });
  return Math.min(...windows) <= Math.max(...windows) / 2;
}

/**
 * Members whose own offset is within this many hours of the group's are taken
 * to live by its clock. Four allows for coding until five in the morning;
 * more would turn people on another continent into night owls.
 */
const SAME_ZONE_HOURS = 4;
/** With fewer rhythms than this there is no "most of them" to agree on a clock. */
const MIN_CLOCK_VOTES = 3;

/** Difference between two offsets the short way round the clock. */
function hoursApart(a: number, b: number): number {
  const d = Math.abs(a - b) % 24;
  return Math.min(d, 24 - d);
}

/**
 * One offset for the whole group.
 *
 * A member's own offset assumes that everybody goes quiet at two in the
 * morning. That is good enough to put midnight between two days, but it hides
 * the very people a night owl award is for: someone who codes until five gets
 * a clock that runs three hours slow. Friends mostly share a timezone, and
 * their habits average out, so the offset closest to most of them is the
 * better clock. Members far from it count the same however far they are, so a
 * few in another part of the world do not drag it towards them.
 */
export function sharedClock(recaps: MemberRecap[]): number | null {
  const offsets = recaps.filter((r) => keepsHours(r.utcHours)).map((r) => r.offset);
  if (offsets.length < MIN_CLOCK_VOTES) return null;
  let best = { clock: 0, cost: Infinity };
  for (let clock = -11; clock <= 13; clock++) {
    const cost = offsets.reduce((sum, offset) => sum + Math.min(hoursApart(offset, clock), SAME_ZONE_HOURS) ** 2, 0);
    if (cost < best.cost) best = { clock, cost };
  }
  return best.clock;
}

/**
 * On how many days a member was active in each local hour, by the group's
 * clock or else their own; null without a rhythm to read one from.
 */
export function localHours(recap: MemberRecap, clock: number | null): number[] | null {
  if (!keepsHours(recap.utcHours)) return null;
  const offset = clock !== null && hoursApart(recap.offset, clock) <= SAME_ZONE_HOURS ? clock : recap.offset;
  return Array.from({ length: 24 }, (_, hour) => recap.utcHours[(((hour - offset) % 24) + 24) % 24]);
}

/** The hour someone is active in on the most days. */
export function busiestHour(hours: number[]): number {
  return hours.indexOf(Math.max(...hours));
}

/** The hour the most member-days were active in, each member by `localHours`; null when nobody has habits to count. */
export function groupHour(recap: GroupRecap): number | null {
  const sum = new Array<number>(24).fill(0);
  for (const { recap: member } of recap.members) {
    const hours = member.activeDays >= MIN_HABIT_DAYS ? localHours(member, recap.clock) : null;
    hours?.forEach((days, hour) => { sum[hour] += days; });
  }
  return Math.max(...sum) > 0 ? busiestHour(sum) : null;
}

/** With fewer active days than this there are no habits to name. */
export const MIN_HABIT_DAYS = 20;
/** An hour a member is active in on at least this share of their days is a habit. */
const HABIT_SHARE = 0.25;
/** The hour one day's evening ends and the next one's morning begins. */
const DAWN = 5;

export interface Habit {
  hour: number;
  days: number;
  /** For comparing members: later (or earlier) wins, then more often. */
  score: number;
}

/**
 * The latest hour a member is habitually up coding, if that is ten at night or
 * later. Needs the group's clock: by their own, everybody stops at two.
 */
export function lateHabit(recap: MemberRecap, clock: number | null): Habit | null {
  const hours = clock === null ? null : localHours(recap, clock);
  if (!hours || recap.activeDays < MIN_HABIT_DAYS) return null;
  for (let i = 23; i >= 22 - DAWN; i--) {
    const hour = (DAWN + i) % 24;
    const share = hours[hour] / recap.activeDays;
    if (share >= HABIT_SHARE) return { hour, days: hours[hour], score: i + 1 + Math.min(share, 0.99) };
  }
  return null;
}

/** The earliest hour a member habitually starts, if that is before nine. */
export function earlyHabit(recap: MemberRecap, clock: number | null): Habit | null {
  const hours = clock === null ? null : localHours(recap, clock);
  if (!hours || recap.activeDays < MIN_HABIT_DAYS) return null;
  for (let hour = DAWN; hour < 9; hour++) {
    const share = hours[hour] / recap.activeDays;
    if (share >= HABIT_SHARE) return { hour, days: hours[hour], score: 24 - hour + Math.min(share, 0.99) };
  }
  return null;
}

// ── Titles ───────────────────────────────────────────────────

export type Title =
  | { id: "grinder"; days: number }
  | { id: "pioneer"; models: number }
  | { id: "marathon"; days: number; inGroup: boolean }
  | { id: "rookie"; day: number }
  | { id: "owl" | "lark"; hour: number; days: number }
  | { id: "weekend"; percent: number }
  | { id: "daily"; days: number; of: number }
  | { id: "burst"; times: number }
  | { id: "collector"; models: number }
  | { id: "switcher"; from: AgentSource; to: AgentSource }
  | { id: "loyal"; source: AgentSource; days: number; of: number }
  | { id: "steady"; days: number };

const ROOKIE_DAYS = 30;

/** Cost of the dearest day against the usual one, or 0 when the usual one was free. */
function burstOf(recap: MemberRecap): number {
  const cents = recap.dayCents.filter((_, day) => isActive(recap, day)).sort((a, b) => a - b);
  const usual = cents[Math.floor(cents.length / 2)];
  return usual > 0 ? cents[cents.length - 1] / usual : 0;
}

function weekendShare(recap: MemberRecap, period: RecapPeriod): number {
  const first = new Date(period.startMs).getUTCDay();
  let days = 0;
  for (let day = 0; day < recap.dayAgents.length; day++) if (isActive(recap, day) && (first + day) % 7 % 6 === 0) days++;
  return days / recap.activeDays;
}

/** The main agents of a member's first and last twenty active days, when they differ and each held most of its stretch. */
function switched(recap: MemberRecap): { from: AgentSource; to: AgentSource } | null {
  const codes = recap.dayAgents.replace(/\./g, "");
  if (codes.length < 2 * MIN_HABIT_DAYS) return null;
  const holder = (part: string) => [...new Set(part)].find((code) => part.split(code).length - 1 > part.length * 0.7);
  const from = holder(codes.slice(0, MIN_HABIT_DAYS));
  const to = holder(codes.slice(-MIN_HABIT_DAYS));
  if (!from || !to || from === to) return null;
  return { from: recap.agents[parseInt(from, 36)].source, to: recap.agents[parseInt(to, 36)].source };
}

/** One title each, by the first rule that fits. The three that compare members go to the actual best. */
export function pickTitles(
  members: RecapMember[],
  standings: Standing[],
  firsts: FirstUse[][],
  clock: number | null,
  period: RecapPeriod,
  elapsed: number,
): Title[] {
  const streaks = members.map((m) => longestStreak(m.recap).length);
  const grinders = leaders(standings.map((s) => (s.firstDays.length >= 3 ? s.firstDays.length : null)));
  const runners = leaders(streaks.map((days) => (days >= 14 ? days : null)));
  const first = pioneers(firsts);
  const alone = members.length === 1;

  return members.map(({ recap }, i): Title => {
    if (grinders.includes(i)) return { id: "grinder", days: standings[i].firstDays.length };
    if (first.includes(i)) return { id: "pioneer", models: firsts[i].length };
    if (alone ? streaks[i] >= 60 : runners.includes(i)) return { id: "marathon", days: streaks[i], inGroup: !alone };
    if (recap.firstDay >= elapsed - ROOKIE_DAYS) return { id: "rookie", day: recap.firstDay };
    if (recap.activeDays < MIN_HABIT_DAYS) return { id: "steady", days: recap.activeDays };
    const late = lateHabit(recap, clock);
    if (late && late.hour < DAWN && late.hour >= 2) return { id: "owl", hour: late.hour, days: late.days };
    const early = earlyHabit(recap, clock);
    if (early && early.hour < 8) return { id: "lark", hour: early.hour, days: early.days };
    const weekend = weekendShare(recap, period);
    if (weekend >= 0.36) return { id: "weekend", percent: Math.round(weekend * 100) };
    const since = elapsed - recap.firstDay;
    if (since >= 60 && recap.activeDays >= 0.85 * since) return { id: "daily", days: recap.activeDays, of: since };
    if (recap.modelCount >= 20) return { id: "collector", models: recap.modelCount };
    const change = switched(recap);
    if (change) return { id: "switcher", ...change };
    const burst = burstOf(recap);
    if (burst >= 25) return { id: "burst", times: Math.round(burst) };
    const main = recap.agents[0];
    if (main.mainDays >= 0.95 * recap.activeDays) return { id: "loyal", source: main.source, days: main.mainDays, of: recap.activeDays };
    return { id: "steady", days: recap.activeDays };
  });
}

// ── Agents by month ──────────────────────────────────────────

/**
 * Which agent the days went to, month by month. Counted in member-days, not
 * in tokens or cost, for the reason the week row counts votes: in most groups
 * one or two people outspend everyone else put together, and a chart of spend
 * would be a chart of them.
 */
export function monthlyMix(recaps: MemberRecap[], period: RecapPeriod): MonthMix[] {
  return periodMonths(period).map(({ month, from, to }) => {
    const days = new Map<AgentSource, number>();
    let total = 0;
    for (const recap of recaps) {
      for (let day = from; day < to; day++) {
        const source = agentOnDay(recap, day);
        if (!source) continue;
        days.set(source, (days.get(source) ?? 0) + 1);
        total++;
      }
    }
    const shares = [...days]
      .map(([source, count]) => ({ source, days: count }))
      .sort((a, b) => b.days - a.days || a.source.localeCompare(b.source));
    return { month, span: to - from, total, shares };
  });
}

/**
 * The same for models, by the days each was used on. One day can count for
 * several, so the shares may add up to more than the month's total.
 */
export function monthlyModels(recaps: MemberRecap[], period: RecapPeriod): MonthMix<string>[] {
  return monthlyMix(recaps, period).map((month, i) => {
    const days = new Map<string, number>();
    for (const { models } of recaps) {
      for (const { name, months } of models) if (months[i]) days.set(name, (days.get(name) ?? 0) + months[i]);
    }
    const shares = [...days]
      .map(([source, count]) => ({ source, days: count }))
      .sort((a, b) => b.days - a.days || a.source.localeCompare(b.source));
    return { ...month, shares };
  });
}

const MIN_MONTH_DAYS = 5;

/**
 * Whether a month has enough coding in it to say who led. The first months of
 * a group are often one early member's handful of days, and a share of those
 * says nothing about the group.
 */
export function isThinMonth(month: MonthMix<string>, mix: MonthMix<string>[]): boolean {
  return month.total < Math.max(MIN_MONTH_DAYS, Math.max(...mix.map((m) => m.total)) / 10);
}

/** Who led for a stretch of months, and how much of the year that stretch reaches. */
export interface LeadRun<T extends string = AgentSource> {
  source: T;
  /** Months, 0 to 11. */
  from: number;
  to: number;
  reach: "all" | "until" | "since" | "between";
}

/** The monthly lead as consecutive runs, without the months too thin to have one. */
export function leadRuns<T extends string>(mix: MonthMix<T>[]): LeadRun<T>[] {
  const runs: Array<{ source: T; from: number; to: number }> = [];
  mix.forEach((month, i) => {
    if (isThinMonth(month, mix) || month.shares.length === 0) return;
    const previous = runs[runs.length - 1];
    const top = month.shares.filter((share) => share.days === month.shares[0].days);
    // A tied month stays with whoever already led; nobody took it from them.
    const leader = top.find((share) => share.source === previous?.source) ?? top[0];
    if (previous?.source === leader.source) previous.to = i;
    else runs.push({ source: leader.source, from: i, to: i });
  });
  const busy = mix.flatMap((month, i) => (month.total > 0 ? [i] : []));
  const first = busy[0];
  const final = busy[busy.length - 1];
  return runs.map((run) => {
    const { source, from, to } = run;
    // "until" and "since" claim every month on their side, so they are kept
    // for runs that really do reach the first or last month with any activity.
    const reach = from === to ? "between"
      : from === first && to === final ? "all"
      : from === first ? "until"
      : to === final && final === mix.length - 1 ? "since"
      : "between";
    return { source, from: mix[from].month, to: mix[to].month, reach };
  });
}
