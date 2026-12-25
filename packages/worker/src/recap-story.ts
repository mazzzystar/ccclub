// What a recap says, screen by screen, and what goes on its poster. No markup
// and no drawing: recap-view.ts and recap-poster.ts take it from here.
import type { AgentSource } from "@ccclub/shared";
import { fmtTokensShort } from "./activity-core.js";
import { agentName } from "./recap-copy.js";
import type { Copy } from "./recap-copy.js";
import {
  MIN_HABIT_DAYS, agentOnDay, busiestHour, earlyHabit, groupHour, isActive, lateHabit, leaders, leadRuns, localHours, longestReign, longestStreak, monthlyMix,
  monthlyModels, periodDays, periodMonths, pioneers,
} from "./recap-core.js";
import type { GroupRecap, LeadRun, MemberRecap, MonthMix, RecapPeriod } from "./recap-core.js";

/**
 * The year as one character per day: "." has not happened, "0" idle, "1"
 * active, "2" to "5" lit, from faint to full. Every screen shows the same
 * year with different days lit, so scrolling reads as one picture changing.
 */
export type YearFill = string;

export type Graphic =
  | { kind: "year"; fill: YearFill }
  | { kind: "hours"; days: number[]; at: number; note: string }
  | { kind: "months"; mix: MonthMix[]; note: string };

export interface Screen {
  id: string;
  label: string;
  /** Set as large as the column allows. A cover has two lines. */
  hero: string[];
  unit?: string;
  /** Whether the hero is a figure to count up to. */
  counts?: boolean;
  sentence: string;
  graphic?: Graphic;
}

export interface PosterContent {
  over: string;
  headline: string;
  line: string;
  /** Value and label, an even number of them. The link preview has room for the first four. */
  facts: Array<[string, string]>;
  fill: YearFill;
  /** The hour of day most of the coding happened at, which decides the images' look; null when there is none to name. */
  hour: number | null;
}

export interface RosterEntry {
  name: string;
  href?: string;
  title: string;
}

export interface Story {
  accent: AgentSource;
  screens: Screen[];
  roster?: { label: string; entries: RosterEntry[] };
  poster: PosterContent;
}

/**
 * Six in all: the first four `facts`, then `more` in order, passing over what
 * is already said. An even number when there are fewer, so that no row is left
 * half empty.
 */
function posterFacts(facts: Array<[string, string]>, more: Array<[string, string]>): Array<[string, string]> {
  const first = facts.slice(0, 4);
  const said = new Set(first.map(([, label]) => label));
  const all = [...first, ...more.filter(([, label]) => !said.has(label))].slice(0, 6);
  return all.slice(0, all.length - (all.length % 2));
}

// ── The year strip ───────────────────────────────────────────

function yearFill(recap: GroupRecap, active: (day: number) => boolean, lit: (day: number) => boolean | number): YearFill {
  return Array.from({ length: periodDays(recap.period) }, (_, day) => {
    if (day >= recap.elapsed) return ".";
    const light = Number(lit(day));
    if (light > 0) return String(Math.min(5, 1 + Math.ceil(light * 4)));
    return active(day) ? "1" : "0";
  }).join("");
}

/** A member's days by how heavy they were, measured against their own heaviest: it is their year, not a comparison. */
function memberHeat(recap: GroupRecap, member: MemberRecap): YearFill {
  const level = (day: number) => parseInt(member.dayLevels[day], 36);
  const top = Math.max(1, ...Array.from(member.dayLevels, (_, day) => level(day)));
  // Even the lightest active day has to show.
  return yearFill(recap, () => false, (day) => (isActive(member, day) ? Math.max(0.1, (level(day) / top - 0.4) / 0.6) : 0));
}

function groupHeat(recap: GroupRecap): YearFill {
  const top = Math.max(...recap.dayCounts);
  return yearFill(recap, () => false, (day) => recap.dayCounts[day] / top);
}

function within(stretch: { from: number; length: number }): (day: number) => boolean {
  return (day) => day >= stretch.from && day < stretch.from + stretch.length;
}

/** A shade for each stretch a model led, the latest full and no two neighbours alike. */
function relayFill(recap: GroupRecap, active: (day: number) => boolean, runs: LeadRun<string>[]): YearFill {
  const months = periodMonths(recap.period);
  return yearFill(recap, active, (day) => {
    const { month } = months.find(({ to }) => day < to)!;
    const at = runs.findIndex((run) => month >= run.from && month <= run.to);
    return at >= 0 && active(day) ? (4 - ((runs.length - 1 - at) % 4)) / 4 : 0;
  });
}

const RELAY_SHOWN = 4;

/** The longest stretches, in the order they happened. */
function mainStretches(runs: LeadRun<string>[]): LeadRun<string>[] {
  const kept = [...runs].sort((a, b) => b.to - b.from - (a.to - a.from) || b.from - a.from).slice(0, RELAY_SHOWN);
  return runs.filter((run) => kept.includes(run));
}

const DAY_MS = 86_400_000;

function dateOf(copy: Copy, period: RecapPeriod, day: number): string {
  return copy.date(period.startMs + day * DAY_MS);
}

/** The date of a first day that came after the first month, else "". */
function lateStart(copy: Copy, recap: GroupRecap, member: MemberRecap): string {
  return member.firstDay >= periodMonths(recap.period)[0].to ? dateOf(copy, recap.period, member.firstDay) : "";
}

function titleOf(copy: Copy, recap: GroupRecap, i: number, group: string): { name: string; why: string } {
  const title = recap.titles[i];
  const date = title.id === "rookie" ? dateOf(copy, recap.period, title.day) : "";
  return { name: copy.titleName[title.id], why: copy.titleWhy(title, { group, date }) };
}

// ── One person ───────────────────────────────────────────────

/**
 * The story of the member at `i`. `groupName` is the group the recap was built
 * from, or "" when the reader did not come through one; first places and the
 * titles that compare people need it.
 */
export function personStory(recap: GroupRecap, i: number, groupName: string, copy: Copy): Story {
  const { name, recap: me } = recap.members[i];
  const { period } = recap;
  const text = copy.person;
  const active = (day: number) => isActive(me, day);
  const lit = (test: (day: number) => boolean): Graphic => ({ kind: "year", fill: yearFill(recap, active, test) });
  const heat = memberHeat(recap, me);
  const streak = longestStreak(me);
  const standing = recap.standings[i];
  const main = me.agents[0];
  const title = titleOf(copy, recap, i, groupName);
  const screens: Screen[] = [{
    id: "cover",
    label: "ccclub",
    hero: text.cover(name),
    sentence: groupName,
    graphic: { kind: "year", fill: heat },
  }];

  screens.push({
    id: "days",
    label: text.days.label,
    hero: [String(me.activeDays)],
    unit: text.days.unit(me.activeDays),
    counts: true,
    sentence: text.days.body(streak.length, lateStart(copy, recap, me)),
    graphic: lit(streak.length >= 3 ? within(streak) : active),
  });

  const { best, miss, firstDays, firstWeeks } = standing;
  if (firstDays.length > 0) {
    const won = new Set(firstDays);
    screens.push({
      id: "wins",
      label: text.wins.label,
      hero: [String(firstDays.length)],
      unit: text.wins.unit(firstDays.length),
      counts: true,
      sentence: text.wins.body(firstDays.length, firstWeeks, groupName),
      graphic: lit((day) => won.has(day)),
    });
  } else if (firstWeeks > 0) {
    screens.push({
      id: "wins",
      label: text.weekWins.label,
      hero: [String(firstWeeks)],
      unit: text.weekWins.unit(firstWeeks),
      counts: true,
      sentence: text.weekWins.body(groupName),
      graphic: lit(active),
    });
  } else if (best) {
    const day = best.rank === 2 && miss ? miss.day : best.day;
    screens.push({
      id: "wins",
      label: text.best.label,
      hero: [text.best.rank(best.rank)],
      sentence: best.rank === 2 && miss
        ? text.best.miss(dateOf(copy, period, miss.day), `$${(miss.cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`)
        : text.best.body(dateOf(copy, period, best.day), best.field, groupName),
      graphic: lit((d) => d === day),
    });
  }

  if (me.peakTokens > 0 && me.activeDays > 1) {
    screens.push({
      id: "peak",
      label: text.peak.label,
      hero: [dateOf(copy, period, me.peakDay)],
      sentence: text.peak.body(me.peakTokens, me.dayCents[me.peakDay] / 100),
      graphic: lit((day) => day === me.peakDay),
    });
  }

  screens.push({
    id: "agent",
    label: text.agent.label,
    hero: [agentName(main.source)],
    sentence: text.agent.body(main.daysUsed, copy.lead(leadRuns(monthlyMix([me], period))), me.agents.length === 1),
    graphic: lit((day) => agentOnDay(me, day) === main.source),
  });

  const model = me.models[0];
  const relay = leadRuns(monthlyModels([me], period));
  if (relay.length > 0) {
    const current = relay[relay.length - 1].source;
    screens.push({
      id: "model",
      label: text.model.label,
      hero: [current],
      sentence: text.model.body(relay.length - 1, current, model.name, model.days),
      graphic: { kind: "year", fill: relayFill(recap, active, relay) },
    });
  }

  const hours = me.activeDays >= MIN_HABIT_DAYS ? localHours(me, recap.clock) : null;
  const at = hours ? busiestHour(hours) : null;
  if (hours && at !== null) {
    screens.push({
      id: "hour",
      label: text.hour.label,
      hero: [copy.hour(at)],
      sentence: text.hour.body(at, hours[at]),
      graphic: { kind: "hours", days: hours, at, note: text.hour.note },
    });
  }

  screens.push({
    id: "total",
    label: text.total.label,
    hero: [fmtTokensShort(me.tokens)],
    unit: text.total.unit,
    counts: true,
    sentence: text.total.body(me.costUSD, me.turns),
    graphic: lit(active),
  });

  screens.push({
    id: "title",
    label: text.title,
    hero: [title.name],
    sentence: title.why,
    graphic: { kind: "year", fill: heat },
  });

  // The poster's headline already says what the title is for.
  const told = recap.titles[i].id;
  const facts: Array<[string, string]> = [];
  if (told !== "steady" && told !== "daily") facts.push(copy.facts.days(me.activeDays));
  if (firstDays.length > 0 && told !== "grinder") facts.push(copy.facts.wins(firstDays.length));
  if (streak.length >= 3 && told !== "marathon") facts.push(copy.facts.streak(streak.length));
  if (me.peakTokens > 0) facts.push(copy.facts.peak(me.peakTokens, dateOf(copy, period, me.peakDay)));
  if (told !== "loyal") facts.push(copy.facts.agent(agentName(main.source), main.daysUsed));
  if (model) facts.push(copy.facts.model(model.name));
  facts.push(copy.facts.total(me.tokens));

  const more: typeof facts = [];
  if (firstDays.length === 0) {
    if (firstWeeks > 0) more.push(copy.facts.weekWins(firstWeeks));
    else if (best) more.push(copy.facts.best(text.best.rank(best.rank)));
  }
  // An owl's or a lark's title names an hour already.
  if (at !== null && told !== "owl" && told !== "lark") more.push(copy.facts.hour(copy.hour(at)));
  more.push(copy.facts.total(me.tokens));
  if (model) more.push(copy.facts.model(model.name));
  if (me.modelCount > 1 && told !== "collector") more.push(copy.facts.tried(me.modelCount));

  return {
    accent: main.source,
    screens,
    poster: { over: text.cover(name).join(" "), headline: title.name, line: title.why, facts: posterFacts(facts, more), fill: heat, hour: at },
  };
}

/** The extra screen for a group with nobody else in it. */
export function aloneScreen(story: Story, copy: Copy): Screen {
  return { id: "alone", label: copy.alone.label, hero: [copy.alone.hero], sentence: copy.alone.body, graphic: story.screens[0].graphic };
}

// ── A group ──────────────────────────────────────────────────

export function groupStory(recap: GroupRecap, groupName: string, copy: Copy): Story {
  const { members, period, standings } = recap;
  const text = copy.group;
  const covered = (day: number) => recap.dayCounts[day] > 0;
  const lit = (test: (day: number) => boolean): Graphic => ({ kind: "year", fill: yearFill(recap, covered, test) });
  const nameOf = (i: number) => members[i].name;
  const namesOf = (winners: number[]) => copy.names(winners.map(nameOf));
  const heat = groupHeat(recap);
  const screens: Screen[] = [{
    id: "cover",
    label: "ccclub",
    hero: text.cover(groupName),
    sentence: text.coverBody(members.length, recap.memberDays),
    graphic: { kind: "year", fill: heat },
  }];
  const facts: Array<[string, string]> = [];

  const wins = standings.map((s) => s.firstDays.length);
  const champions = leaders(wins);
  if (champions.length > 0) {
    const most = wins[champions[0]];
    // Only one clear second gets named, and only below one clear first.
    const nextDays = Math.max(0, ...wins.filter((n) => n < most));
    const next = wins.flatMap((n, i) => (n === nextDays && n > 0 ? [i] : []));
    const named = champions.length === 1 && next.length === 1 ? nameOf(next[0]) : "";
    const won = new Set(champions.flatMap((i) => standings[i].firstDays));
    screens.push({
      id: "champion",
      label: text.champion.label,
      hero: [namesOf(champions)],
      sentence: text.champion.body(most, named, nextDays),
      graphic: lit((day) => won.has(day)),
    });
    facts.push([namesOf(champions), copy.facts.champion(most)]);
  }

  const reigns = standings.map((s) => longestReign(s, period));
  const rulers = leaders(reigns.map((r) => (r.length >= 3 ? r.length : null)));
  if (rulers.length === 1) {
    const reign = reigns[rulers[0]];
    screens.push({
      id: "reign",
      label: text.reign.label,
      hero: [nameOf(rulers[0])],
      sentence: text.reign.body(reign.length, dateOf(copy, period, reign.from), dateOf(copy, period, reign.from + reign.length - 1)),
      graphic: lit(within(reign)),
    });
  }

  const hottest = leaders(members.map((m) => m.recap.peakTokens || null));
  if (hottest.length === 1) {
    const { recap: r } = members[hottest[0]];
    screens.push({
      id: "peak",
      label: text.peak.label,
      hero: [nameOf(hottest[0])],
      sentence: text.peak.body(dateOf(copy, period, r.peakDay), r.peakTokens, r.dayCents[r.peakDay] / 100),
      graphic: lit((day) => day === r.peakDay),
    });
  }

  const present = leaders(members.map((m) => m.recap.activeDays));
  if (present.length > 0) {
    const streak = present.length === 1 ? longestStreak(members[present[0]].recap).length : 0;
    screens.push({
      id: "attendance",
      label: text.attendance.label,
      hero: [namesOf(present)],
      sentence: text.attendance.body(members[present[0]].recap.activeDays, streak),
      graphic: lit((day) => present.some((i) => isActive(members[i].recap, day))),
    });
    facts.push([namesOf(present), copy.facts.attendance(members[present[0]].recap.activeDays)]);
  }

  const late = members.map((m) => lateHabit(m.recap, recap.clock));
  const mornings = members.map((m) => earlyHabit(m.recap, recap.clock));
  const owls = leaders(late.map((habit) => habit?.score ?? null));
  if (owls.length === 1) {
    const owl = late[owls[0]]!;
    const larks = leaders(mornings.map((habit) => habit?.score ?? null));
    const lark = larks.length === 1 && larks[0] !== owls[0] ? larks[0] : null;
    const me = members[owls[0]].recap;
    screens.push({
      id: "owl",
      label: text.owl.label,
      hero: [nameOf(owls[0])],
      sentence: text.owl.body(owl.days, copy.hour(owl.hour), lark === null ? "" : nameOf(lark), lark === null ? "" : copy.hour(mornings[lark]!.hour)),
      graphic: { kind: "hours", days: localHours(me, recap.clock)!, at: owl.hour, note: copy.person.hour.note },
    });
    facts.push([nameOf(owls[0]), copy.facts.owl(copy.hour(owl.hour))]);
  }
  if (hottest.length === 1) facts.push([nameOf(hottest[0]), copy.facts.groupPeak(members[hottest[0]].recap.peakTokens)]);

  const camps = new Map<AgentSource, number>();
  for (const { recap: r } of members) camps.set(r.agents[0].source, (camps.get(r.agents[0].source) ?? 0) + 1);
  const ranked = [...camps].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  screens.push({
    id: "camps",
    label: text.camps.label,
    hero: [ranked.length === 1 ? agentName(ranked[0][0]) : ranked.slice(0, 3).map(([, n]) => n).join(" : ")],
    sentence: text.camps.body(ranked.slice(0, 3).map(([source, n]) => [agentName(source), n]), copy.lead(leadRuns(recap.mix))),
    graphic: { kind: "months", mix: recap.mix, note: text.camps.note },
  });

  const relay = leadRuns(monthlyModels(members.map((m) => m.recap), period));
  if (relay.length > 0) {
    screens.push({
      id: "relay",
      label: text.relay.label,
      hero: [relay.length > 1 ? text.relay.hero(relay.length - 1) : relay[0].source],
      sentence: relay.length > 1 ? copy.relay(mainStretches(relay)) : text.relay.unchanged,
      graphic: { kind: "year", fill: relayFill(recap, covered, relay) },
    });
  }

  const early = pioneers(recap.firsts);
  if (early.length > 0) {
    const own = recap.firsts[early[0]];
    // The one most of the group followed them onto says the most.
    const example = [...own].sort((x, y) => y.users - x.users || y.day - x.day)[0];
    const days = new Set(early.flatMap((i) => recap.firsts[i].map((use) => use.day)));
    screens.push({
      id: "pioneer",
      label: text.pioneer.label,
      hero: [namesOf(early)],
      sentence: text.pioneer.body(own.length, early.length === 1 ? example.name : "", dateOf(copy, period, example.day)),
      graphic: lit((day) => days.has(day)),
    });
  }

  const duel = ranked.slice(0, 2);
  const more: typeof facts = [[
    duel.length > 1 ? duel.map(([, n]) => n).join(" : ") : agentName(duel[0][0]),
    copy.facts.camps(duel.map(([source]) => agentName(source))),
  ]];
  if (early.length > 0) more.push([namesOf(early), copy.facts.pioneer(recap.firsts[early[0]].length)]);
  else if (relay.length > 1) more.push([text.relay.hero(relay.length - 1), copy.facts.relay]);
  else if (relay.length > 0) more.push([relay[0].source, copy.facts.relayUnchanged]);
  if (rulers.length === 1) more.push([nameOf(rulers[0]), copy.facts.reign(reigns[rulers[0]].length)]);
  more.push(copy.facts.covered(recap.coveredDays));

  screens.push({
    id: "total",
    label: text.total.label,
    hero: [fmtTokensShort(recap.tokens)],
    unit: copy.person.total.unit,
    counts: true,
    sentence: text.total.body(recap.costUSD, recap.coveredDays, recap.elapsed),
    graphic: lit(covered),
  });

  const accent = [...recap.mix.flatMap((month) => month.shares)
    .reduce((sum, share) => sum.set(share.source, (sum.get(share.source) ?? 0) + share.days), new Map<AgentSource, number>())]
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))[0][0];

  return {
    accent,
    screens,
    roster: {
      label: text.everyone,
      entries: members.map(({ name, href }, i) => ({ name, href, title: titleOf(copy, recap, i, groupName).name })),
    },
    poster: {
      over: copy.facts.groupOver(members.length),
      headline: groupName,
      line: copy.facts.groupLine(recap.memberDays, recap.tokens),
      facts: posterFacts(facts, more),
      fill: heat,
      hour: groupHour(recap),
    },
  };
}
