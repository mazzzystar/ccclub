// "Recap for a period": what a stretch of the calendar looked like for one
// member and for a group. The calendar year is the only period wired up; the
// aggregation takes any range of whole days, so a shorter recap can reuse it.
//
// Pure: no routes, no KV, no rendering, so tests can load it directly.
import { AGENT_LABELS, activityLevelFor, computeActivityStats, isRankedSource } from "@ccclub/shared";
import type { AgentSource, UsageBlock } from "@ccclub/shared";
import { aggregateDays, fmtTokensShort } from "./activity-core.js";
import { castMemberVotes, noteMemberBlock } from "./week-winners.js";
import type { MemberWeek, WeekTally } from "./week-winners.js";

const DAY_MS = 86_400_000;
const HALF_HOUR_MS = 1_800_000;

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

export function agentLabel(source: AgentSource): string {
  return source === "claude" ? "Claude Code" : AGENT_LABELS[source];
}

const MONTH = new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" });
const MONTH_SHORT = new Intl.DateTimeFormat("en", { month: "short", timeZone: "UTC" });

/** "Aug 9" for a day of the period, with a space that does not break across lines. */
export function dayLabel(period: RecapPeriod, day: number): string {
  const date = new Date(period.startMs + day * DAY_MS);
  return `${MONTH_SHORT.format(date)}\u00a0${date.getUTCDate()}`;
}

/** The calendar months a period touches, as day ranges within it. */
export function periodMonths(period: RecapPeriod): Array<{ name: string; short: string; from: number; to: number }> {
  const months = [];
  let ms = period.startMs;
  while (ms < period.endMs) {
    const date = new Date(ms);
    const next = Math.min(period.endMs, Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
    months.push({
      name: MONTH.format(date),
      short: MONTH_SHORT.format(date),
      from: (ms - period.startMs) / DAY_MS,
      to: (next - period.startMs) / DAY_MS,
    });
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
  const seen = new Set<number>();
  for (const ms of blockTimes) seen.add(Math.floor(ms / 3_600_000));
  if (seen.size < MIN_ACTIVE_HOURS) return 0;
  const byHour = new Array<number>(24).fill(0);
  for (const hour of seen) byHour[hour % 24]++;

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

/** Everything a recap needs from one member's history: about a kilobyte. */
export interface MemberRecap {
  activeDays: number;
  longestStreak: number;
  /** First and last active day, as day indexes within the period. */
  firstDay: number;
  lastDay: number;
  peakDay: number;
  peakTokens: number;
  tokens: number;
  costUSD: number;
  turns: number;
  weekendDays: number;
  /** Most consecutive half hours with usage in every one of them. */
  longestRun: number;
  /** By days as the day's main agent, then by days touched. */
  agents: Array<{ source: AgentSource; mainDays: number; daysUsed: number }>;
  /** One character per day of the period: "." idle, else a base-36 index into `agents`. */
  dayAgents: string;
  /** One character per day: the shared activity level (0–12) in base 36. */
  dayLevels: string;
  /** Model ids without their date suffix, by days used. */
  models: Array<{ name: string; days: number }>;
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
  const halfHours = new Set<number>();
  for (const { block, ms } of inPeriod) {
    const day = Math.floor((ms + tz * 60_000 - period.startMs) / DAY_MS);
    const source = block.source ?? "claude";
    noteMemberBlock(bySource, day, source, block.costUSD, block.totalTokens);
    addTo(daysUsed, source, day);
    for (const model of block.models ?? []) {
      const name = modelName(model);
      if (name) addTo(modelDays, name, day);
    }
    // Early clients uploaded longer blocks, which cannot show an unbroken run.
    if (Date.parse(block.blockEnd) - ms <= HALF_HOUR_MS) halfHours.add(Math.floor(ms / HALF_HOUR_MS));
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
  let turns = 0;
  let weekendDays = 0;
  for (const day of days.values()) {
    const index = dayIndex(day.d);
    dayAgents[index] = agents.findIndex((agent) => agent.source === mainOf.get(index)).toString(36);
    dayLevels[index] = activityLevelFor(day.tokens).toString(36);
    turns += day.chats;
    if (new Date(period.startMs + index * DAY_MS).getUTCDay() % 6 === 0) weekendDays++;
  }
  const active = [...mainOf.keys()];

  return {
    activeDays: stats.activeDays,
    longestStreak: stats.longestStreak,
    firstDay: Math.min(...active),
    lastDay: Math.max(...active),
    peakDay: stats.peakDay ? dayIndex(stats.peakDay) : Math.min(...active),
    peakTokens: stats.peakDayTokens,
    tokens: stats.totalTokens,
    costUSD: stats.totalCost,
    turns,
    weekendDays,
    longestRun: longestConsecutive(halfHours),
    agents,
    dayAgents: dayAgents.join(""),
    dayLevels: dayLevels.join(""),
    models: [...modelDays]
      .map(([name, used]) => ({ name, days: used.size }))
      .sort((a, b) => b.days - a.days || a.name.localeCompare(b.name))
      .slice(0, 5),
  };
}

function addTo<K>(map: Map<K, Set<number>>, key: K, value: number): void {
  const set = map.get(key);
  if (set) set.add(value);
  else map.set(key, new Set([value]));
}

function longestConsecutive(values: Set<number>): number {
  let longest = 0;
  let run = 0;
  let previous = NaN;
  for (const value of [...values].sort((a, b) => a - b)) {
    run = value - previous === 1 ? run + 1 : 1;
    previous = value;
    if (run > longest) longest = run;
  }
  return longest;
}

/** Provider prefixes, tags and release dates split one model into several; "" for placeholders like "<synthetic>". */
export function modelName(id: string): string {
  const name = id.trim().split("/").pop()!.replace(/[-@]20\d{2}-?\d{2}-?\d{2}$/, "").replace(/\[.*?\]/g, "").trim();
  return /^<|^unknown$/i.test(name) ? "" : name.slice(0, 40);
}

/** The agent of a member's day, or null when they were idle. */
export function agentOnDay(recap: MemberRecap, day: number): AgentSource | null {
  const code = recap.dayAgents[day];
  return code === "." || code === undefined ? null : recap.agents[parseInt(code, 36)].source;
}

// ── A group ──────────────────────────────────────────────────

export interface RecapMember {
  name: string;
  /** Where the name leads on a group's page; absent where it leads nowhere. */
  href?: string;
  recap: MemberRecap;
}

export interface MonthMix {
  name: string;
  short: string;
  /** Days in the month. */
  span: number;
  /** Member-days in the month. */
  total: number;
  /** Largest first. */
  shares: Array<{ source: AgentSource; days: number }>;
}

export interface Award {
  label: string;
  /** One name, or two on an exact tie. */
  names: string[];
  detail: string;
}

export interface GroupRecap {
  period: RecapPeriod;
  /** Days of the period that have begun. */
  elapsed: number;
  /** Members with activity, most active days first. */
  members: RecapMember[];
  memberDays: number;
  /** Days on which at least one member was active. */
  coveredDays: number;
  firstDay: number;
  tokens: number;
  costUSD: number;
  mix: MonthMix[];
  awards: Award[];
}

export function buildGroupRecap(people: RecapMember[], period: RecapPeriod, nowMs: number): GroupRecap {
  const members = [...people].sort((a, b) =>
    b.recap.activeDays - a.recap.activeDays || b.recap.tokens - a.recap.tokens || a.name.localeCompare(b.name));
  const total = periodDays(period);
  // Somewhere it is already tomorrow: a member's own last day may be a day
  // ahead of UTC, and no one can have coded on more days than have begun.
  const today = Math.floor((nowMs - period.startMs) / DAY_MS);
  const elapsed = Math.max(0, Math.min(total, Math.max(today, ...members.map((m) => m.recap.lastDay)) + 1));

  const covered = new Set<number>();
  for (const { recap } of members) {
    for (let day = 0; day < total; day++) if (recap.dayAgents[day] !== ".") covered.add(day);
  }
  const sum = (pick: (recap: MemberRecap) => number) => members.reduce((acc, m) => acc + pick(m.recap), 0);

  return {
    period,
    elapsed,
    members,
    memberDays: sum((r) => r.activeDays),
    coveredDays: covered.size,
    firstDay: members.length ? Math.min(...members.map((m) => m.recap.firstDay)) : 0,
    tokens: sum((r) => r.tokens),
    costUSD: sum((r) => r.costUSD),
    mix: monthlyMix(members.map((m) => m.recap), period),
    awards: pickAwards(members, period, elapsed),
  };
}

/**
 * Which agent the days went to, month by month. Counted in member-days, not
 * in tokens or cost, for the reason the week row counts votes: in most groups
 * one or two people outspend everyone else put together, and a chart of spend
 * would be a chart of them.
 */
export function monthlyMix(recaps: MemberRecap[], period: RecapPeriod): MonthMix[] {
  return periodMonths(period).map(({ name, short, from, to }) => {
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
    return { name, short, span: to - from, total, shares };
  });
}

const MIN_MONTH_DAYS = 5;

/**
 * Whether a month has enough coding in it to say who led. The first months of
 * a group are often one early member's handful of days, and a share of those
 * says nothing about the group.
 */
export function isThinMonth(month: MonthMix, mix: MonthMix[]): boolean {
  return month.total < Math.max(MIN_MONTH_DAYS, Math.max(...mix.map((m) => m.total)) / 10);
}

export function isSingleAgent(mix: MonthMix[]): boolean {
  return new Set(mix.flatMap((month) => month.shares.map((share) => share.source))).size === 1;
}

/** The monthly mix as one sentence, or "" when no month has enough to say. */
export function leadSentence(mix: MonthMix[]): string {
  const runs: Array<{ source: AgentSource; from: number; to: number }> = [];
  mix.forEach((month, i) => {
    if (isThinMonth(month, mix)) return;
    const previous = runs[runs.length - 1];
    const top = month.shares.filter((share) => share.days === month.shares[0].days);
    // A tied month stays with whoever already led; nobody took it from them.
    const leader = top.find((share) => share.source === previous?.source) ?? top[0];
    if (previous?.source === leader.source) previous.to = i;
    else runs.push({ source: leader.source, from: i, to: i });
  });
  if (runs.length === 0) return "";
  if (isSingleAgent(mix)) return `${agentLabel(runs[0].source)} and nothing else.`;

  const busy = mix.flatMap((month, i) => (month.total > 0 ? [i] : []));
  const first = busy[0];
  const final = busy[busy.length - 1];
  const name = (i: number) => mix[i].name;
  const last = runs[runs.length - 1];
  if (runs.length > 4) {
    return `The lead changed hands ${runs.length - 1} times, ending with ${agentLabel(last.source)}.`;
  }
  // "until" and "since" claim every month on their side, so they are kept for
  // runs that really do reach the first or last month with any activity.
  const phrases = runs.map((run, i) => {
    const lead = i === 0 ? `${agentLabel(run.source)} led` : agentLabel(run.source);
    if (run.from === first && run.to === final && run.from !== run.to) return `${lead} throughout`;
    if (run.from === run.to) return `${lead} in ${name(run.from)}`;
    if (run.from === first) return `${lead} until ${name(run.to)}`;
    if (run.to === final && final === mix.length - 1) return `${lead} since ${name(run.from)}`;
    if (run.to === run.from + 1) return `${lead} in ${name(run.from)} and ${name(run.to)}`;
    return `${lead} from ${name(run.from)} to ${name(run.to)}`;
  });
  return `${phrases.join(", ")}.`;
}

// ── Superlatives ─────────────────────────────────────────────

/** With fewer active days than this a member is listed but never singled out. */
const MIN_AWARD_DAYS = 10;
const MAX_AWARDS = 6;
/** Half hours. Shorter runs are an ordinary sitting. */
export const MIN_RUN = 12;
/** Below this many different winners, one member may be named more than once. */
const MIN_AWARDS = 3;

/** The longest unbroken run in hours, or in whole days once it is several. */
export function runLength(recap: MemberRecap): string {
  const hours = Math.floor(recap.longestRun / 2);
  return hours >= 72 ? `${Math.floor(hours / 24)} days` : `${hours} hours`;
}

interface AwardCategory {
  label: string;
  /** The score to compare, or null when this member is not in the running. */
  score(recap: MemberRecap): number | null;
  detail(recap: MemberRecap): string;
  /** How it reads as an aside when its winner also has the most active days. */
  aside?(recap: MemberRecap): string;
}

function awardCategories(period: RecapPeriod, elapsed: number): AwardCategory[] {
  const number = (n: number) => n.toLocaleString("en-US");
  const since = (r: MemberRecap) => elapsed - r.firstDay;
  const atLeast = (value: number, min: number) => (value >= min ? value : null);
  return [
    {
      label: "Most active days",
      score: (r) => r.activeDays,
      detail: (r) => `${r.activeDays} days`,
    },
    {
      label: "Longest streak",
      score: (r) => atLeast(r.longestStreak, 5),
      detail: (r) => `${r.longestStreak} days in a row`,
      aside: (r) => (r.longestStreak === r.activeDays ? "all in\u00a0a\u00a0row" : `${r.longestStreak} of them in\u00a0a\u00a0row`),
    },
    {
      label: "Biggest day",
      score: (r) => r.peakTokens || null,
      detail: (r) => `${fmtTokensShort(r.peakTokens)} tokens on ${dayLabel(period, r.peakDay)}`,
    },
    {
      label: "Most turns",
      score: (r) => atLeast(r.turns, 100),
      detail: (r) => `${number(r.turns)} turns`,
    },
    {
      // Measured from each member's own first day, so joining late is no handicap.
      label: "Fewest days off",
      score: (r) => (since(r) >= 60 ? atLeast(r.activeDays / since(r), 0.6) : null),
      detail: (r) => `${r.activeDays} of ${since(r)} days since ${dayLabel(period, r.firstDay)}`,
    },
    {
      label: "Longest unbroken run",
      score: (r) => atLeast(r.longestRun, MIN_RUN),
      detail: (r) => `${runLength(r)} without an idle half\u00a0hour`,
    },
    {
      label: "Widest range",
      score: (r) => atLeast(r.agents.filter((agent) => agent.daysUsed >= 5).length, 3),
      detail: (r) => `${r.agents.filter((agent) => agent.daysUsed >= 5).length} agents, each on 5 days or more`,
    },
    {
      label: "Never switched",
      score: (r) => (r.agents.length === 1 ? atLeast(r.activeDays, 30) : null),
      detail: (r) => `${r.activeDays} days, only ${agentLabel(r.agents[0].source)}`,
    },
    {
      label: "Most weekends",
      score: (r) => atLeast(r.weekendDays, 10),
      detail: (r) => `${r.weekendDays} weekend days`,
    },
    {
      label: "Most tokens",
      score: (r) => r.tokens,
      detail: (r) => `${fmtTokensShort(r.tokens)} tokens`,
    },
  ];
}

/**
 * The superlatives to show, one per member as far as possible. The winner of
 * a category is always the real one: a member who already has an award is
 * never passed over for the runner-up, the category is simply left out. Only
 * when that leaves fewer than three does anyone get named twice.
 */
export function pickAwards(members: RecapMember[], period: RecapPeriod, elapsed: number): Award[] {
  const running = members.filter((member) => member.recap.activeDays >= MIN_AWARD_DAYS);
  if (members.length < 2 || running.length === 0) return [];

  const named = new Set<RecapMember>();
  const picked: Array<{ order: number; winners: RecapMember[]; award: Award }> = [];
  const repeats: typeof picked = [];
  awardCategories(period, elapsed).forEach((category, order) => {
    let best = 0;
    let winners: RecapMember[] = [];
    for (const member of running) {
      const score = category.score(member.recap);
      if (score == null || score < best) continue;
      winners = score > best ? [member] : [...winners, member];
      best = score;
    }
    // More than two people level is not a distinction, and two whose details
    // read differently would need two lines to tell the truth.
    const details = new Set(winners.map((winner) => category.detail(winner.recap)));
    if (winners.length === 0 || winners.length > 2 || details.size > 1) return;
    const entry = { order, winners, award: { label: category.label, names: winners.map((w) => w.name), detail: [...details][0] } };
    if (!winners.some((winner) => named.has(winner))) {
      winners.forEach((winner) => named.add(winner));
      picked.push(entry);
      return;
    }
    const top = picked[0];
    if (category.aside && top.order === 0 && winners.length === 1 && top.winners.length === 1 && top.winners[0] === winners[0]) {
      top.award.detail += `, ${category.aside(winners[0].recap)}`;
    } else {
      repeats.push(entry);
    }
  });

  const shown = picked.slice(0, MAX_AWARDS);
  while (shown.length < MIN_AWARDS && repeats.length > 0) shown.push(repeats.shift()!);
  return shown.sort((a, b) => a.order - b.order).map((entry) => entry.award);
}

// ── Plain text ───────────────────────────────────────────────

/** One line of a chat message, whatever whitespace the names in it carried. */
function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function plural(n: number, word: string): string {
  return `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
}

export function peopleCount(n: number): string {
  return n === 1 ? "1 person" : `${n} people`;
}

export function groupText(groupName: string, recap: GroupRecap, url: string): string {
  const lines = [
    `${groupName}, ${recap.period.id} on ccclub`,
    `${peopleCount(recap.members.length)}, ${plural(recap.memberDays, "day")} of coding between them, ${fmtTokensShort(recap.tokens)} tokens.`,
    ...recap.awards.slice(0, 3).map((award) => `${award.label}: ${award.names.join(" and ")}, ${award.detail}.`),
    leadSentence(recap.mix),
    url,
  ];
  return lines.map(oneLine).filter(Boolean).join("\n");
}

export function memberText(title: string, recap: GroupRecap, url: string): string {
  const { recap: r } = recap.members[0];
  const lines = [
    `${title}, ${recap.period.id} on ccclub`,
    `Coded on ${r.activeDays} of ${plural(memberSpan(recap, r), "day")}${sinceLabel(recap.period, r)}, ${fmtTokensShort(r.tokens)} tokens.`,
    `Longest streak: ${plural(r.longestStreak, "day")}.`,
    `Biggest day: ${dayLabel(recap.period, r.peakDay)}, ${fmtTokensShort(r.peakTokens)} tokens.`,
    leadSentence(recap.mix),
    url,
  ];
  return lines.map(oneLine).filter(Boolean).join("\n");
}

/** Days a member had, counted from the start of the period or from their first day when that came later. */
export function memberSpan(recap: GroupRecap, member: MemberRecap): number {
  return recap.elapsed - (sinceLabel(recap.period, member) ? member.firstDay : 0);
}

/** " since Mar 14" for a history that starts after the first month, else "". */
export function sinceLabel(period: RecapPeriod, recap: MemberRecap): string {
  return recap.firstDay >= periodMonths(period)[0].to ? ` since ${dayLabel(period, recap.firstDay)}` : "";
}
