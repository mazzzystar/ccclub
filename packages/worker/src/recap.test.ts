// @ts-expect-error tests run under node, whose types the Worker does not load
import { readFileSync } from "node:fs";
// @ts-expect-error as above
import { createRequire } from "node:module";
import { Resvg, initWasm } from "@resvg/resvg-wasm";
import jsQR from "jsqr";
import { describe, expect, it, vi } from "vitest";
import type { GroupRecord, UsageBlock, UsageData } from "@ccclub/shared";
import type { Env } from "./types.js";
import {
  buildGroupRecap, dayOffsetMinutes, firstUses, lateHabit, leadRuns, leaders, localHours, longestReign, longestStreak, modelName,
  monthlyModels, pioneers, sharedClock, summarizeMember, yearPeriod,
} from "./recap-core.js";
import type { RecapMember } from "./recap-core.js";
import { COPY } from "./recap-copy.js";
import { CJK_FONT_PATH, LATIN_TEXT, fitEms, fontCoverage, needsCjk, ogTextFor, ogTextIn } from "./og-cjk.js";
import type { OgText } from "./og-cjk.js";
import { FACE_PATHS, groundFor } from "./recap-art.js";
import { GROUND, posterDraft, posterSvg, previewSvg } from "./recap-drawing.js";
import { LOOKS, headlineLines, lookAt, lookOf, quantity } from "./recap-poster.js";
import { groupStory, personStory } from "./recap-story.js";
import type { Story } from "./recap-story.js";
import { recapRoute } from "./recap.js";
import { OPEN_CLUB_CODE } from "./open-club.js";

const YEAR = yearPeriod(2026);
const NOW = Date.UTC(2026, 11, 25, 12);
const HALF_HOUR = 1_800_000;

function block(start: string | number, extra: Partial<UsageBlock> = {}): UsageBlock {
  const ms = new Date(start).getTime();
  return {
    source: "claude",
    blockStart: new Date(ms).toISOString(),
    blockEnd: new Date(ms + HALF_HOUR).toISOString(),
    inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0,
    totalTokens: 1_000_000, costUSD: 1, models: [], entryCount: 1, chatCount: 1,
    ...extra,
  };
}

/** One block at noon UTC on each of `count` days. */
function days(from: string, count: number, extra: Partial<UsageBlock> = {}): UsageBlock[] {
  const start = Date.parse(`${from}T12:00:00Z`);
  return Array.from({ length: count }, (_, i) => block(start + i * 86_400_000, extra));
}

function member(name: string, blocks: UsageBlock[], joinedDay = 0): RecapMember {
  return { userId: name, name, joinedDay, recap: summarizeMember(blocks, YEAR)! };
}

describe("summarizeMember", () => {
  it("is null without activity in the year, whatever the other years hold", () => {
    expect(summarizeMember([], YEAR)).toBeNull();
    expect(summarizeMember([...days("2025-11-01", 20), ...days("2027-01-02", 5)], YEAR)).toBeNull();
    expect(summarizeMember(days("2026-03-01", 3, { source: "openclaw" }), YEAR)).toBeNull();
    expect(summarizeMember(days("2026-03-01", 3, { totalTokens: 0, costUSD: 0, entryCount: 0 }), YEAR)).toBeNull();
  });

  it("counts only the year's own days of a streak that crosses New Year", () => {
    const recap = summarizeMember(days("2025-12-20", 20), YEAR)!; // through Jan 8
    expect(recap.activeDays).toBe(8);
    expect(longestStreak(recap)).toEqual({ from: 0, length: 8 });
    expect(recap.firstDay).toBe(0);
    const end = summarizeMember(days("2026-12-29", 10), YEAR)!;
    expect(end.activeDays).toBe(3);
    expect(end.lastDay).toBe(364);
  });

  it("gives each day to the agent that cost the most, and to volume when nothing was priced", () => {
    const recap = summarizeMember([
      block("2026-02-01T10:00:00Z", { costUSD: 1, totalTokens: 900 }),
      block("2026-02-01T11:00:00Z", { source: "codex", costUSD: 2, totalTokens: 10 }),
      block("2026-02-02T10:00:00Z", { costUSD: 0, totalTokens: 900 }),
      block("2026-02-02T11:00:00Z", { source: "codex", costUSD: 0, totalTokens: 10 }),
      block("2026-02-03T10:00:00Z", { source: "codex" }),
    ], YEAR)!;
    expect(recap.agents).toEqual([
      { source: "codex", mainDays: 2, daysUsed: 3 },
      { source: "claude", mainDays: 1, daysUsed: 2 },
    ]);
    expect(recap.dayAgents.slice(30, 35)).toBe(".010.");
    expect(recap.dayAgents).toHaveLength(365);
  });

  it("finds the biggest day and what it cost", () => {
    const recap = summarizeMember([
      ...days("2026-05-01", 5),
      block("2026-05-07T10:00:00Z", { totalTokens: 50_000_000, costUSD: 12.34 }),
    ], YEAR)!;
    expect(recap.peakTokens).toBe(50_000_000);
    expect(recap.peakDay).toBe(126);
    expect(recap.dayCents[126]).toBe(1234);
  });

  it("keeps when each model was used, most days first", () => {
    const recap = summarizeMember([
      ...days("2026-01-01", 3, { models: ["m-one-20260101", "m-two"] }),
      ...days("2026-01-04", 2, { models: ["m-two", "codex-auto-review"] }),
    ], YEAR)!;
    expect(recap.models).toMatchObject([{ name: "m-two", days: 5, first: 0 }, { name: "m-one", days: 3, first: 0 }]);
    expect(recap.modelCount).toBe(2);
    const later = summarizeMember(days("2026-01-30", 5, { models: ["m-two"] }), YEAR)!;
    expect(later.models).toEqual([{ name: "m-two", days: 5, first: 29, months: [2, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }]);
  });

  it("does not take Claude Code's helper for a choice", () => {
    const haiku = "claude-haiku-4-5-20251001";
    const recap = summarizeMember([
      ...days("2026-01-01", 5, { models: ["claude-opus-5", haiku] }),
      ...days("2026-01-06", 9, { models: [haiku] }),
    ], YEAR)!;
    expect(recap.models).toMatchObject([{ name: "claude-haiku-4-5", days: 9 }, { name: "claude-opus-5", days: 5 }]);
    expect(summarizeMember(days("2026-01-01", 5, { models: ["claude-opus-5", haiku] }), YEAR)!.modelCount).toBe(1);
  });

  it("merges the dated and prefixed ids of one model", () => {
    expect(modelName("claude-sonnet-4-5-20250929")).toBe("claude-sonnet-4-5");
    expect(modelName("openrouter/anthropic/claude-sonnet-4-5")).toBe("claude-sonnet-4-5");
    for (const id of ["[pi] kimi-k3", "FW-Kimi-K3", "moonshotai/Kimi-K3", "[pi] group/kimi-k3-256k", "kimi-k3@500k"]) expect(modelName(id)).toBe("kimi-k3");
    for (const id of ["claude-opus-4.6", "claude-opus-4-6-thinking"]) expect(modelName(id)).toBe("claude-opus-4-6");
    expect(modelName("gpt-5.1-codex-max")).toBe("gpt-5.1-codex-max");
    expect(modelName("codex-auto-review")).toBe("");
    expect(modelName("<synthetic>")).toBe("");
  });
});

describe("dayOffsetMinutes", () => {
  /** Sixty days of coding on every hour from `from` to `to`, local time at `offset`. */
  const workdays = (from: number, to: number, offset: number) => {
    const out: UsageBlock[] = [];
    for (let day = 0; day < 60; day++) {
      for (let hour = from; hour < to; hour++) out.push(block(Date.UTC(2026, 2, 1 + day, hour - offset)));
    }
    return out;
  };
  const offsetOf = (blocks: UsageBlock[]) => dayOffsetMinutes(blocks.map((b) => Date.parse(b.blockStart))) / 60;

  it("puts midnight inside the hours a member is idle", () => {
    expect(Math.abs(offsetOf(workdays(10, 26, 8)) - 8)).toBeLessThanOrEqual(1);
    expect(Math.abs(offsetOf(workdays(9, 23, -7)) - -7)).toBeLessThanOrEqual(2);
  });

  it("keeps an afternoon west of Greenwich on one day", () => {
    // 10:00 to 20:00 in UTC-7 crosses midnight UTC; in UTC it would count 61 days.
    expect(summarizeMember(workdays(10, 20, -7), YEAR)!.activeDays).toBe(60);
  });

  it("falls back to UTC when there is too little to read a rhythm from", () => {
    expect(dayOffsetMinutes([])).toBe(0);
    expect(offsetOf(days("2026-03-01", 10))).toBe(0);
  });
});

describe("buildGroupRecap", () => {
  it("adds members up and counts the days anyone was active", () => {
    const recap = buildGroupRecap([
      member("Ann", days("2026-03-01", 10)),
      member("Bo", days("2026-03-06", 20)),
    ], YEAR, NOW);
    expect(recap.members.map((m) => m.name)).toEqual(["Bo", "Ann"]);
    expect(recap.memberDays).toBe(30);
    expect(recap.coveredDays).toBe(25);
    expect(recap.tokens).toBe(30_000_000);
    expect(recap.elapsed).toBe(359);
  });

  it("stops at the year's last day when it is read later", () => {
    expect(buildGroupRecap([member("Ann", days("2026-03-01", 10))], YEAR, Date.UTC(2027, 1, 1)).elapsed).toBe(365);
  });
});

/** Usage on the given days of January, at a cost per day. */
function january(costs: Record<number, number>): UsageBlock[] {
  return Object.entries(costs).map(([day, costUSD]) => block(Date.UTC(2026, 0, Number(day), 12), { costUSD }));
}

describe("first place", () => {
  const standings = (people: RecapMember[], now = NOW) => {
    const recap = buildGroupRecap(people, YEAR, now);
    return Object.fromEntries(recap.members.map((m, i) => [m.name, recap.standings[i]]));
  };

  it("needs company, and goes to the higher cost", () => {
    const { Ann, Bo } = standings([
      member("Ann", january({ 5: 3, 6: 1, 7: 9 })),
      member("Bo", january({ 5: 2, 6: 2.5 })),
    ]);
    expect(Ann.firstDays).toEqual([4]); // alone on the 7th
    expect(Bo.firstDays).toEqual([5]);
    expect(Bo.best).toEqual({ rank: 1, day: 5, field: 2 });
  });

  it("does not count days from before someone joined", () => {
    const { Ann, Bo } = standings([member("Ann", january({ 5: 3, 8: 3 }), 6), member("Bo", january({ 5: 2, 8: 2 }))]);
    expect(Ann.firstDays).toEqual([7]);
    expect(Bo.firstDays).toEqual([]);
  });

  it("counts an exact tie for both", () => {
    const { Ann, Bo } = standings([member("Ann", january({ 5: 3 })), member("Bo", january({ 5: 3 }))]);
    expect([Ann.firstDays, Bo.firstDays]).toEqual([[4], [4]]);
  });

  it("remembers the closest second place", () => {
    const { Bo } = standings([member("Ann", january({ 5: 9, 6: 4, 7: 9 })), member("Bo", january({ 5: 1, 6: 3.8, 7: 5 }))]);
    expect(Bo.best).toEqual({ rank: 2, day: 4, field: 2 });
    expect(Bo.miss).toEqual({ day: 5, cents: 20 });
  });

  it("sums weeks from Monday to Sunday and leaves out the ones New Year cuts", () => {
    // Jan 1 2026 is a Thursday; the first whole week is Jan 5 to 11.
    const { Ann, Bo } = standings([
      member("Ann", january({ 1: 50, 2: 50, 5: 1, 6: 1, 7: 10 })),
      member("Bo", january({ 1: 1, 5: 2, 6: 2 })),
    ]);
    expect([Ann.firstWeeks, Bo.firstWeeks]).toEqual([1, 0]);
    expect(Bo.firstDays).toEqual([4, 5]);
  });

  it("waits until a day and a week are over everywhere", () => {
    const people = [member("Ann", january({ 5: 3 })), member("Bo", january({ 5: 2 }))];
    expect(standings(people, Date.UTC(2026, 0, 6, 11)).Ann.firstDays).toEqual([]);
    expect(standings(people, Date.UTC(2026, 0, 6, 12)).Ann.firstDays).toEqual([4]);
    expect(standings(people, Date.UTC(2026, 0, 11, 23)).Ann.firstWeeks).toBe(0);
    expect(standings(people, Date.UTC(2026, 0, 12, 12)).Ann.firstWeeks).toBe(1);
  });

  it("finds the longest reign", () => {
    const { Ann } = standings([
      member("Ann", january({ 5: 3, 6: 3, 7: 1, 8: 3, 9: 3, 10: 3 })),
      member("Bo", january({ 5: 2, 6: 2, 7: 2, 8: 2, 9: 2, 10: 2 })),
    ]);
    expect(longestReign(Ann, YEAR)).toEqual({ from: 7, length: 3 });
  });
});

describe("leaders", () => {
  it("names a winner or two level ones, never a third and never a zero", () => {
    expect(leaders([3, 7, 1])).toEqual([1]);
    expect(leaders([7, 7, 1])).toEqual([0, 1]);
    expect(leaders([7, 7, 7])).toEqual([]);
    expect(leaders([0, null])).toEqual([]);
  });
});

describe("the group's clock", () => {
  /** Sixty days of coding from `from` to `to` o'clock in UTC+8. */
  const routine = (from: number, to: number) => {
    const out: UsageBlock[] = [];
    for (let day = 0; day < 60; day++) for (let hour = from; hour < to; hour++) out.push(block(Date.UTC(2026, 2, 1 + day, hour - 8)));
    return summarizeMember(out, YEAR)!;
  };

  it("shows a late night that the member's own clock would hide", () => {
    const owl = routine(13, 28); // until four in the morning
    const clock = sharedClock([routine(9, 24), routine(10, 25), routine(9, 24), owl])!;
    expect(Math.abs(clock - 8)).toBeLessThanOrEqual(1);
    expect(lateHabit(owl, clock)!.hour).toBeGreaterThanOrEqual(3);
    expect(lateHabit(owl, null)).toBeNull();
    expect(lateHabit(routine(9, 18), clock)).toBeNull();
  });

  it("makes no claim about someone active around the clock", () => {
    const always = routine(0, 24);
    expect(localHours(always, 8)).toBeNull();
    expect(lateHabit(always, 8)).toBeNull();
  });

  it("is not agreed on by two, and leaves faraway members on their own", () => {
    expect(sharedClock([routine(9, 24), routine(10, 25)])).toBeNull();
    const faraway = routine(21, 36); // the same routine as 9 to 24, twelve hours over
    expect(localHours(faraway, 8)!.slice(3, 8).reduce((a, b) => a + b, 0)).toBe(0);
  });
});

describe("titles", () => {
  const titlesOf = (people: RecapMember[]) => {
    const recap = buildGroupRecap(people, YEAR, NOW);
    return Object.fromEntries(recap.members.map((m, i) => [m.name, recap.titles[i]]));
  };

  it("gives everybody one, by the first rule that fits", () => {
    const weekend = Array.from({ length: 25 }, (_, week) => days("2026-01-03", 2).map((b) =>
      block(Date.parse(b.blockStart) + week * 7 * 86_400_000, { source: week % 2 ? "claude" : "codex" }))).flat();
    const titles = titlesOf([
      member("Top", days("2026-02-01", 30, { costUSD: 9 })),
      member("Long", days("2026-02-01", 90, { costUSD: 2 })),
      member("New", days("2026-12-10", 5)),
      member("Sat", weekend),
      member("Loyal", [...days("2026-05-01", 13), ...days("2026-06-01", 13)]),
      member("Few", days("2026-04-01", 4)),
      member("Moved", [...days("2026-05-01", 12), ...days("2026-06-01", 13), ...days("2026-08-01", 12, { source: "codex" }), ...days("2026-09-01", 13, { source: "codex" })]),
    ]);
    expect(titles.Top).toEqual({ id: "grinder", days: 30 });
    expect(titles.Long).toEqual({ id: "marathon", days: 90, inGroup: true });
    expect(titles.New).toEqual({ id: "rookie", day: 343 });
    expect(titles.Sat).toMatchObject({ id: "weekend", percent: 100 });
    expect(titles.Loyal).toEqual({ id: "loyal", source: "claude", days: 26, of: 26 });
    expect(titles.Few).toEqual({ id: "steady", days: 4 });
    expect(titles.Moved).toEqual({ id: "switcher", from: "claude", to: "codex" });
  });

  it("compares nobody in a group of one", () => {
    expect(titlesOf([member("Ann", days("2026-02-01", 30))]).Ann).toMatchObject({ id: "loyal" });
    expect(titlesOf([member("Ann", days("2026-02-01", 90))]).Ann).toEqual({ id: "marathon", days: 90, inGroup: false });
  });
});

describe("leadRuns", () => {
  const runs = (blocks: UsageBlock[]) => leadRuns(buildGroupRecap([member("Ann", blocks)], YEAR, NOW).mix);

  it("claims a side of the year only when it reaches it", () => {
    const switchover = runs([...days("2026-01-01", 130), ...days("2026-05-11", 229, { source: "codex" })]);
    expect(switchover.map((run) => run.reach)).toEqual(["until", "since"]);
    expect(COPY.en.lead(switchover)).toBe("Claude Code led until April, Codex since May.");
    expect(COPY.zh.lead(switchover)).toBe("1 到 4 月是 Claude Code，5 月起是 Codex。");
    expect(runs([...days("2026-01-01", 90), ...days("2026-04-01", 90, { source: "codex" })])[1].reach).toBe("between");
  });

  it("lets no thin month name a leader", () => {
    expect(runs([block("2026-01-05T12:00:00Z"), ...days("2026-03-01", 60, { source: "codex" })]).map((run) => run.source)).toEqual(["codex"]);
  });
});

describe("the model relay", () => {
  const relay = (...people: UsageBlock[][]) => leadRuns(monthlyModels(people.map((blocks) => summarizeMember(blocks, YEAR)!), YEAR));
  const on = (from: string, count: number, model: string) => days(from, count, { models: [model] });
  const screen = (people: RecapMember[], id: string, lang: "zh" | "en" = "zh") =>
    groupStory(buildGroupRecap(people, YEAR, NOW), "G", COPY[lang]).screens.find((s) => s.id === id);

  it("goes to the model with the most member-days in a month, and joins months with one leader", () => {
    const runs = relay(
      [...on("2026-01-01", 120, "m-1"), ...on("2026-05-01", 238, "m-2")],
      [...on("2026-04-01", 61, "m-1"), ...on("2026-07-01", 177, "m-3")],
      on("2026-07-01", 177, "m-3"),
    );
    // In May one is on each model, and nobody has taken the lead from m-1.
    expect(runs.map(({ source, from, to }) => [source, from, to])).toEqual([["m-1", 0, 4], ["m-2", 5, 5], ["m-3", 6, 11]]);
    expect(COPY.zh.relay(runs)).toBe("1\u00a0到\u00a05\u00a0月 m-1，6\u00a0月 m-2，7\u00a0月起 m-3。");
    expect(COPY.en.relay(runs)).toBe("m-1 until May, m-2 in June, m-3 since July.");
  });

  it("lets no thin month hand it over", () => {
    expect(relay([...on("2026-01-01", 2, "m-0"), ...on("2026-02-01", 60, "m-1")]).map((run) => run.source)).toEqual(["m-1"]);
    expect(relay(on("2026-03-01", 3, "m-1"))).toEqual([]);
  });

  it("counts the handovers, and names the leader when there were none", () => {
    const bo = member("Bo", on("2026-01-01", 20, "m-1"));
    expect(screen([member("Ann", [...on("2026-01-01", 31, "m-1"), ...on("2026-02-01", 28, "m-2")]), bo], "relay")).toMatchObject({
      label: "模型接力", hero: ["换了\u00a01\u00a0代"],
    });
    expect(screen([member("Ann", on("2026-01-01", 59, "m-1")), bo], "relay")).toMatchObject({ hero: ["m-1"] });
  });

  it("tells a long relay by its four longest stretches", () => {
    const months = ["01", "02", "03", "04", "05", "06", "07", "08"];
    // Two months of each of the first two, then a new one every month.
    const names = ["a", "a", "b", "b", "c", "d", "e", "f"];
    const ann = member("Ann", months.flatMap((month, i) => on(`2026-${month}-01`, 20, `m-${names[i]}`)));
    const shown = screen([ann, member("Bo", on("2026-01-01", 9, "m-a"))], "relay")!;
    expect(shown.hero).toEqual(["换了\u00a05\u00a0代"]);
    expect(shown.sentence.match(/m-\w/g)).toEqual(["m-a", "m-b", "m-e", "m-f"]);
  });

  it("tells a person what they are on now and what stayed longest", () => {
    const model = (blocks: UsageBlock[], lang: "zh" | "en" = "zh") =>
      personStory(buildGroupRecap([member("Ann", blocks)], YEAR, NOW), 0, "", COPY[lang]).screens.find((s) => s.id === "model");
    const moved = [...on("2026-01-01", 90, "m-1"), ...on("2026-04-01", 30, "m-2")];
    expect(model(moved)).toMatchObject({ label: "你的模型", hero: ["m-2"], sentence: "今年换过 1 次主力，陪你最久的是 m-1，90 天。" });
    expect(model(moved, "en")).toMatchObject({ hero: ["m-2"], sentence: "Your main model changed once this year. m-1 stayed longest, 90 days." });
    expect(model(on("2026-01-01", 90, "m-1"))).toMatchObject({ hero: ["m-1"], sentence: "今年没换过主力，陪了你 90 天。" });
    expect(model(on("2026-01-01", 2, "m-1"))).toBeUndefined();
  });
});

describe("first onto a model", () => {
  /** On `base` from January 1, then on each model from its own date. */
  const user = (name: string, starts: Record<string, string>, since = "2026-01-01") => member(name, [
    ...days(since, 20, { models: ["base"] }),
    ...Object.entries(starts).flatMap(([model, from]) => days(from, 3, { models: [model] })),
  ]);
  const names = (people: RecapMember[]) => firstUses(people.map((m) => m.recap)).map((own) => own.map((use) => use.name));

  it("gives a point for each model the group followed them onto", () => {
    const people = [
      user("Ann", { x: "2026-03-01", y: "2026-05-02", alone: "2026-06-01" }),
      user("Bo", { x: "2026-03-05", y: "2026-05-01" }),
      user("Cy", { x: "2026-04-01" }),
    ];
    // In a group under five, one follower is enough.
    expect(names(people)).toEqual([["x"], ["y"], []]);
    // In a larger one it takes three users.
    expect(names([...people, user("Di", {}), user("Ed", {})])).toEqual([["x"], [], [], [], []]);
  });

  it("shares a point between those who started on the same day", () => {
    expect(names([user("Ann", { x: "2026-03-01" }), user("Bo", { x: "2026-03-01" }), user("Cy", { x: "2026-03-02" })])).toEqual([["x"], ["x"], []]);
  });

  it("gives none for what someone already used when their record began", () => {
    // Bo's record starts on March 1: a model used that week is an old habit.
    expect(names([user("Ann", { x: "2026-04-01" }), user("Bo", { x: "2026-03-07" }, "2026-03-01")])).toEqual([[], []]);
    expect(names([user("Ann", { x: "2026-04-01" }), user("Bo", { x: "2026-03-08" }, "2026-03-01")])).toEqual([[], ["x"]]);
  });

  it("needs two points for a screen, the poster and the title", () => {
    const bo = user("Bo", { x: "2026-04-01", y: "2026-06-01" });
    const cy = user("Cy", { y: "2026-06-05" });
    const story = (ann: RecapMember, lang: "zh" | "en" = "zh") => {
      const recap = buildGroupRecap([ann, bo, cy], YEAR, NOW);
      const { screens, poster } = groupStory(recap, "G", COPY[lang]);
      return { screen: screens.find((s) => s.id === "pioneer"), facts: poster.facts, titles: recap.titles.map((t) => t.id), firsts: recap.firsts };
    };
    const twice = story(user("Ann", { x: "2026-03-01", y: "2026-05-01" }));
    expect(twice.screen).toMatchObject({ label: "尝鲜王", hero: ["Ann"], sentence: "2 个新模型，全组第一个用上。比如 y，5\u00a0月\u00a01\u00a0日。" });
    expect(twice.facts).toContainEqual(["Ann", "尝鲜王 · 2 个新模型"]);
    expect(twice.titles).toContain("pioneer");

    const once = story(user("Ann", { x: "2026-03-01" }));
    expect(pioneers(once.firsts)).toEqual([]);
    expect(once.screen).toBeUndefined();
    expect(once.titles).not.toContain("pioneer");
    expect(once.facts.map(([, label]) => label).join()).toContain("模型接力");
  });

  it("never outranks the group's top grinder", () => {
    const ann = member("Ann", [
      ...days("2026-01-01", 40, { models: ["base"], costUSD: 9 }),
      ...days("2026-03-01", 3, { models: ["x"] }), ...days("2026-05-01", 3, { models: ["y"] }),
    ]);
    const recap = buildGroupRecap([ann, user("Bo", { x: "2026-04-01", y: "2026-06-01" })], YEAR, NOW);
    expect(pioneers(recap.firsts).map((i) => recap.members[i].name)).toEqual(["Ann"]);
    expect(recap.titles[recap.members.findIndex((m) => m.name === "Ann")].id).toBe("grinder");
  });
});

describe("the story", () => {
  const ids = (story: Story) => story.screens.map((screen) => screen.id);

  it("skips what a sparse year cannot say", () => {
    const recap = buildGroupRecap([member("Ann", days("2026-12-20", 1))], YEAR, NOW);
    const story = personStory(recap, 0, "", COPY.zh);
    expect(ids(story)).toEqual(["cover", "days", "agent", "total", "title"]);
    expect(story.screens[1].sentence).toBe("12\u00a0月\u00a020\u00a0日才入场，每一天都算数。");
  });

  it("tells a member without a win how close they came", () => {
    const recap = buildGroupRecap([member("Ann", january({ 5: 4 })), member("Bo", january({ 5: 3.8 }))], YEAR, NOW);
    const bo = recap.members.findIndex((m) => m.name === "Bo");
    const screen = (lang: "zh" | "en") => personStory(recap, bo, "Night owls", COPY[lang]).screens.find((s) => s.id === "wins")!;
    expect(screen("zh")).toMatchObject({ label: "最高名次", hero: ["第\u00a02"], sentence: "1\u00a0月\u00a05\u00a0日，离第一只差 $0.20。" });
    expect(screen("en")).toMatchObject({ hero: ["2nd"], sentence: "On Jan\u00a05 you were $0.20 short of first." });
  });

  it("names a runner-up only below one clear winner", () => {
    const champion = (...costs: Array<Record<number, number>>) => {
      const people = costs.map((c, i) => member("ABC"[i], january(c)));
      return groupStory(buildGroupRecap(people, YEAR, NOW), "G", COPY.en).screens.find((s) => s.id === "champion");
    };
    expect(champion({ 5: 9, 6: 9, 7: 1 }, { 5: 1, 6: 1, 7: 9 })).toMatchObject({ hero: ["A"], sentence: "First on 2 days. B came next with 1." });
    expect(champion({ 5: 9, 6: 1 }, { 5: 1, 6: 9 })).toMatchObject({ hero: ["A and B"], sentence: "First on 1 day." });
    expect(champion({ 5: 9, 6: 1, 7: 1 }, { 5: 1, 6: 9, 7: 1 }, { 5: 1, 6: 1, 7: 9 })).toBeUndefined();
  });

  it("has a year on every strip, with nothing lit after today", () => {
    const recap = buildGroupRecap([member("Ann", days("2026-01-01", 100)), member("Bo", days("2026-02-01", 50))], YEAR, NOW);
    for (const story of [groupStory(recap, "G", COPY.zh), personStory(recap, 0, "G", COPY.zh)]) {
      for (const { graphic } of story.screens) {
        if (graphic?.kind !== "year") continue;
        expect(graphic.fill).toMatch(/^[0-5]{359}\.{6}$/);
      }
    }
  });
});

describe("wording about models", () => {
  it("never calls one a favourite: days used say when it came out, not who liked it", () => {
    const people = [
      member("Ann", [...days("2026-01-01", 90, { models: ["m-1"] }), ...days("2026-04-01", 60, { models: ["m-2"] })]),
      member("Bo", days("2026-01-10", 120, { models: ["m-1"] })),
    ];
    const recap = buildGroupRecap(people, YEAR, NOW);
    for (const copy of [COPY.zh, COPY.en]) {
      const stories = [groupStory(recap, "G", copy), personStory(recap, 0, "G", copy), personStory(recap, 1, "G", copy)];
      expect(stories.some((story) => JSON.stringify(story).includes("m-1"))).toBe(true);
      expect(JSON.stringify(stories)).not.toMatch(/favou?rite|最爱|喜欢/i);
    }
  });
});

describe("the poster's facts", () => {
  const labels = (story: Story) => story.poster.facts.map(([, label]) => label);
  const person = (members: RecapMember[], name: string, group: string) => {
    const recap = buildGroupRecap(members, YEAR, NOW);
    return personStory(recap, recap.members.findIndex((m) => m.name === name), group, COPY.en);
  };
  const loser = member("Bo", days("2026-02-01", 60, { costUSD: 0.5, totalTokens: 500, models: ["claude-opus-5-5"] }));
  const winner = member("Ann", days("2026-01-01", 200, { costUSD: 3, totalTokens: 3000, models: ["claude-opus-5-5"] }));

  it("are six that repeat nothing", () => {
    const recap = buildGroupRecap([winner, loser], YEAR, NOW);
    const stories = [
      groupStory(recap, "G", COPY.en),
      person([winner, loser], "Ann", "G"),
      person([winner, loser], "Bo", "G"),
      person([winner], "Ann", "G"),
      person([winner], "Ann", ""),
    ];
    for (const story of stories) {
      expect(labels(story)).toHaveLength(6);
      expect(new Set(labels(story)).size).toBe(6);
    }
  });

  it("say how often a member was first, or how close they came, but only in company", () => {
    const first = person([winner, loser], "Ann", "G").poster;
    expect(`${first.line} ${first.facts.flat().join(" ")}`).toMatch(/60 (days in first place|times)/);
    expect(person([winner, loser], "Bo", "G").poster.facts).toContainEqual(["2nd", "best finish"]);
    expect(labels(person([winner], "Ann", "G")).join()).not.toMatch(/first|finish/);
  });

  it("give the group's score by its two biggest camps", () => {
    const codex = member("Cy", days("2026-03-01", 30, { source: "codex", models: ["gpt-5.5"] }));
    const facts = (members: RecapMember[]) => groupStory(buildGroupRecap(members, YEAR, NOW), "G", COPY.en).poster.facts;
    expect(facts([winner, loser, codex])).toContainEqual(["2 : 1", "Claude Code vs Codex"]);
    expect(facts([winner, loser])).toContainEqual(["Claude Code", "everyone\u2019s main agent"]);
  });

  it("drop a last row they cannot fill", () => {
    expect(labels(person([member("Ann", days("2026-12-20", 1))], "Ann", "")).length % 2).toBe(0);
  });
});

// ── Rendering ────────────────────────────────────────────────

const HOSTILE = `</pre><script>alert(1)</script>"'&`;

function usage(blocks: UsageBlock[]): UsageData {
  return { blocks, lastSync: "2026-12-25T00:00:00Z" };
}

function fakeEnv(values: Record<string, unknown>): { env: Env; gets: string[]; puts: Array<{ key: string; ttl?: number }> } {
  const gets: string[] = [];
  const puts: Array<{ key: string; ttl?: number }> = [];
  const store = new Map(Object.entries(values).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)]));
  const KV = {
    async get(key: string, type?: string) {
      gets.push(key);
      const value = store.get(key) ?? null;
      return type === "json" && value != null ? JSON.parse(value) : value;
    },
    async put(key: string, value: string, options?: KVNamespacePutOptions) {
      puts.push({ key, ttl: options?.expirationTtl });
      store.set(key, value);
    },
  };
  return { env: { KV: KV as unknown as KVNamespace }, gets, puts };
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;

function group(names: string[], name = "Night owls"): GroupRecord {
  return {
    name, code: "ABC123", createdBy: "u0", createdAt: "2026-01-01T00:00:00Z",
    members: names.map((displayName, i) => ({ userId: `u${i}`, displayName, avatar: "", joinedAt: "2026-01-01T00:00:00Z" })),
  };
}

const get = (path: string, env: Env) => recapRoute.request(path, {}, env, ctx);

describe("GET /g/:code/2026", () => {
  it("escapes names everywhere they appear", async () => {
    const { env } = fakeEnv({
      "group:ABC123": group([HOSTILE, "Bo"], HOSTILE),
      "usage:u0": usage(days("2026-01-01", 100)),
      "usage:u1": usage(days("2026-02-01", 50)),
    });
    const body = await (await get("/g/abc123/2026", env)).text();
    expect(body).not.toContain("alert(1)</script>");
    expect(body.match(/<script/g)).toHaveLength(1);
    expect(body).not.toMatch(/undefined|NaN|\[object/);
    expect(body).toContain("&lt;script&gt;alert(1)");
    expect(body).toContain('<meta name="robots" content="noindex" />');
  });

  it("parts a long name in even halves, and lets a long list scroll freely", async () => {
    const people = (count: number) => Array.from({ length: count }, (_, i) => `P${i}`);
    const page = async (names: string[], name: string) => {
      const { env } = fakeEnv({
        "group:ABC123": group(names, name),
        ...Object.fromEntries(names.map((_, i) => [`usage:u${i}`, usage(days("2026-01-01", 5))])),
      });
      return (await get("/g/ABC123/2026?lang=en", env)).text();
    };
    const long = await page(people(12), "今天也要写代码的朋友们");
    // Beside the code to scan. The poster sets its own lines.
    expect(long.match(/<b>今天也要写代<\/b><b>码的朋友们<\/b>|<b>今天也要写<\/b><b>代码的朋友们<\/b>/g)).toHaveLength(1);
    expect(long).toContain('<html lang="en" class="long"');
    const short = await page(people(3), "The late night typing club");
    expect(short).toContain("<b>The late night</b> <b>typing club</b>");
    expect(short).not.toContain('class="long"');
  });

  it("keeps a model's name on one line", async () => {
    const { env } = fakeEnv({
      "group:ABC123": group(["Ann", "Bo"]),
      "usage:u0": usage([...days("2026-01-01", 59, { models: ["gpt-5.6-sol"] }), ...days("2026-03-01", 60, { models: ["claude-opus-5-5"] })]),
      "usage:u1": usage(days("2026-03-01", 10)),
    });
    const body = await (await get("/g/ABC123/2026", env)).text();
    expect(body).toContain('<p class="line"><span class="id">gpt-5.6-sol</span> until February, <span class="id">claude-opus-5-5</span> from March to April.</p>');
  });

  it("reads every member once, then serves from one cached entry", async () => {
    const { env, gets, puts } = fakeEnv({
      "group:ABC123": group(["Ann", "Bo", "Cy"]),
      "usage:u0": usage(days("2026-01-01", 100)),
      "usage:u1": usage(days("2026-02-01", 50)),
    });
    expect((await get("/g/ABC123/2026", env)).status).toBe(200);
    expect(gets.filter((key) => key.startsWith("usage:"))).toHaveLength(3);
    expect(puts).toEqual([{ key: "recap:v3:2026:ABC123", ttl: 43_200 }]);
    gets.length = 0;
    await get("/g/ABC123/2026", env);
    // Cy has no history at all, which is an answer and not a miss.
    expect(gets).toEqual(["group:ABC123", "recap:v3:2026:ABC123"]);
    expect(puts).toHaveLength(1);
  });

  it("shows renames at once and reads only a newcomer's history", async () => {
    const values = {
      "group:ABC123": group(["Ann", "Bo"]),
      "usage:u0": usage(days("2026-01-01", 100)),
      "usage:u1": usage(days("2026-02-01", 50)),
      "usage:u2": usage(days("2026-03-01", 70)),
    };
    const { env, gets } = fakeEnv(values);
    await get("/g/ABC123/2026", env);
    await env.KV.put("group:ABC123", JSON.stringify(group(["Anna", "Bo", "Cy"])));
    gets.length = 0;
    const body = await (await get("/g/ABC123/2026", env)).text();
    expect(gets.filter((key) => key.startsWith("usage:"))).toEqual(["usage:u2"]);
    expect(body).toContain("Anna");
    expect(body).toContain("Cy");
  });

  it("links to members' own recaps the way the board links to profiles", async () => {
    const members = group(["Ann", "Bo"]);
    members.members[0].slug = "ann";
    const { env } = fakeEnv({
      "group:ABC123": members,
      [`group:${OPEN_CLUB_CODE}`]: members,
      "usage:u0": usage(days("2026-01-01", 100)),
      "usage:u1": usage(days("2026-02-01", 50)),
    });
    const res = await get("/g/ABC123/2026", env);
    expect(res.headers.get("Referrer-Policy")).toBe("strict-origin");
    const body = await res.text();
    expect(body).toContain('<a href="/u/ann/2026?g=ABC123">Ann</a>');
    expect(body).toContain('<a href="/u/u1/2026?g=ABC123">Bo</a>');
    expect(body).toContain('class="copy"');
    expect(body).not.toMatch(/gtag|googletagmanager|google-analytics|dataLayer/);
  });

  it("opens on the poster, drawn at once, and ends on it again", async () => {
    const { env } = fakeEnv({
      "group:ABC123": group(["Ann", "Bo"], "Night owls"),
      "usage:u0": usage(days("2026-01-01", 100)),
      "usage:u1": usage(days("2026-02-01", 50)),
    });
    const body = await (await get("/g/ABC123/2026?lang=en", env)).text();
    const sections = [...body.matchAll(/<section id="([a-z]+)"/g)].map(([, id]) => id);
    expect(sections[0]).toBe("poster");
    expect(sections.slice(-2)).toEqual(["end", "scan"]);
    // The story's cover says what the poster says.
    expect(sections).not.toContain("cover");
    expect(body.match(/<h1/g)).toHaveLength(1);
    expect(body).toContain(`<a href="#${sections[1]}">The year, below`);
    const first = body.slice(body.indexOf('<section id="poster"'), body.indexOf(`<section id="${sections[1]}"`));
    // The picture, the way to keep it and the way to pass it on, before anything is scrolled.
    expect(first).toMatch(/<img src="\/g\/ABC123\/2026\/poster\.png\?lang=en&amp;v=6" width="1080" height="1440" alt="[^"]+" fetchpriority="high"/);
    expect(first).toContain('download="ccclub-2026.png">Save image</a>');
    expect(first).toContain('class="copy" data-url="https://ccclub.dev/g/ABC123/2026"');
    // Until the picture is there the browser draws the poster itself, on the frosted ground.
    expect(first).toMatch(/background-image:url\(\/recap\/night-[a-z]+\.jpg\)/);
    expect(first).toContain(">Night owls</text>");
    expect(first).not.toMatch(/<image |<rect width="1080"/);
    // And where the story ends, the same picture.
    expect(body.match(/poster\.png\?lang=en&amp;v=6" width="1080"/g)).toHaveLength(2);
    // Without scripts nothing would bring the picture in.
    expect(body).toContain("<noscript><style>.card img { opacity: 1; }</style></noscript>");
  });

  it("links only the public members of the open club, at one read more", async () => {
    const { env, gets } = fakeEnv({
      [`group:${OPEN_CLUB_CODE}`]: group(["Ann", "Bo"]),
      "usage:u0": usage(days("2026-01-01", 100)),
      "usage:u1": usage(days("2026-02-01", 50)),
      public_users: ["u1"],
    });
    await get(`/g/${OPEN_CLUB_CODE}/2026`, env);
    gets.length = 0;
    const open = await (await get(`/g/${OPEN_CLUB_CODE}/2026`, env)).text();
    expect(gets.sort()).toEqual([`group:${OPEN_CLUB_CODE}`, "public_users", `recap:v3:2026:${OPEN_CLUB_CODE}`]);
    expect(open).toContain("<li><span>Ann</span>");
    expect(open).toContain(`<li><a href="/u/u1/2026?g=${OPEN_CLUB_CODE}">Bo</a>`);
    expect(open.match(/href="\/u\//g)).toHaveLength(1);
  });

  it("answers for unknown groups and for groups without a 2026", async () => {
    const { env } = fakeEnv({ "group:ABC123": group(["Ann"]), "usage:u0": usage(days("2025-05-01", 30)) });
    expect((await get("/g/NOPE/2026", env)).status).toBe(404);
    const res = await get("/g/ABC123/2026", env);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Nobody here has synced any activity from this year.");
    expect((await get("/g/ABC123/2026/og.png", env)).status).toBe(404);
  });
});

describe("GET /u/:handle/2026", () => {
  const people = (publicUsers: string[] = [], name = "Ann") => fakeEnv({
    "slug:ann": "u0",
    "user_groups:u0": ["ABC123"],
    "group:ABC123": group([name]),
    "group:OTHER1": group([]),
    [`group:${OPEN_CLUB_CODE}`]: group([name]),
    "usage:u0": usage(days("2026-01-01", 100)),
    public_users: publicUsers,
  }).env;

  it("escapes the name", async () => {
    const res = await get("/u/ann/2026?g=ABC123", people([], HOSTILE));
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("alert(1)</script>");
  });

  it("answers for a private member exactly as for a handle nobody owns", async () => {
    const env = people();
    const answer = async (path: string) => {
      const res = await get(path, env);
      return { status: res.status, headers: [...res.headers], body: await res.text() };
    };
    for (const query of ["", "?g=OTHER1", "?g=NOPE", `?g=${OPEN_CLUB_CODE}`]) {
      const page = await answer(`/u/ann/2026${query}`);
      expect(page.status).toBe(404);
      expect(page).toEqual(await answer(`/u/nobody/2026${query}`));
      expect(page.body).toContain("This profile is private or does not exist.");
      for (const file of ["og.png", "poster.png"]) {
        const image = await answer(`/u/ann/2026/${file}${query}`);
        expect(image.status).toBe(404);
        expect(image).toEqual(await answer(`/u/nobody/2026/${file}${query}`));
      }
    }
  });

  it("opens a private member's recap with a group's code, uncached and with no link to copy", async () => {
    const res = await get("/u/ann/2026?g=abc123", people());
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("Referrer-Policy")).toBe("strict-origin");
    const body = await res.text();
    expect(body).toContain('<meta property="og:image" content="https://ccclub.dev/u/ann/2026/og.png?g=ABC123&amp;lang=en&amp;v=6" />');
    expect(body).toMatch(/href="\/u\/ann\/2026\/poster\.png\?g=ABC123&amp;lang=en&amp;v=6" download/);
    expect(body).toContain('href="https://ccclub.dev/invite/ABC123"');
    expect(body).toContain("Only people who share a group with Ann can open this page.");
    expect(body).toContain("<code>ccclub profile --public</code>");
    for (const gone of ['class="copy"', "og:url"]) expect(body).not.toContain(gone);
  });

  it("lets a public member copy a link, and names a group only when reached through it", async () => {
    const env = people(["u0"]);
    const plain = await get("/u/ann/2026", env);
    expect(plain.status).toBe(200);
    expect(plain.headers.get("Cache-Control")).toBeNull();
    const body = await plain.text();
    expect(body).toContain('data-url="https://ccclub.dev/u/ann/2026"');
    expect(body).not.toContain("profile --public");
    expect(body).toContain('class="qr" href="https://ccclub.dev"');
    // A public page must not publish a private group's code, nor its name.
    expect(body).not.toMatch(/ABC123|Night owls/);

    // The open club's code opens nobody, but it does name the club for a public member of it.
    const viaClub = await get(`/u/ann/2026?g=${OPEN_CLUB_CODE.toLowerCase()}`, env);
    expect(viaClub.headers.get("Cache-Control")).toBe("private, no-store");
    const club = await viaClub.text();
    expect(club).toContain(`class="qr" href="https://ccclub.dev/invite/${OPEN_CLUB_CODE}"`);
    expect(club).toContain(`/u/ann/2026/poster.png?g=${OPEN_CLUB_CODE}&amp;lang=en&amp;v=6"`);
    expect(club).toContain("Night owls");
    expect(club).toContain('data-url="https://ccclub.dev/u/ann/2026"');
    // A public person who is not in the group it names is shown without one.
    expect(await (await get("/u/ann/2026?g=OTHER1", env)).text()).toBe(body);

    const viaGroup = await get("/u/ann/2026?g=ABC123", env);
    expect(viaGroup.headers.get("Referrer-Policy")).toBe("strict-origin");
    expect(viaGroup.headers.get("Cache-Control")).toBe("private, no-store");
    const named = await viaGroup.text();
    expect(named).toContain('data-url="https://ccclub.dev/u/ann/2026"');
    expect(named).toContain('class="qr" href="https://ccclub.dev/invite/ABC123"');
  });

  it("reads one group and its recap, and no history, once the group has been read", async () => {
    const { env, gets } = fakeEnv({
      "slug:ann": "u0", "group:ABC123": group(["Ann", "Bo"]), public_users: [],
      "usage:u0": usage(days("2026-01-01", 100)), "usage:u1": usage(days("2026-01-01", 10)),
    });
    await get("/g/ABC123/2026", env);
    gets.length = 0;
    await get("/u/ann/2026?g=ABC123", env);
    expect(gets.sort()).toEqual(["group:ABC123", "public_users", "recap:v3:2026:ABC123", "slug:ann"]);
  });

  it("speaks the reader's language and keeps a choice on the way to a member", async () => {
    const { env } = fakeEnv({ "group:ABC123": group(["Ann", "Bo"]), "usage:u0": usage(days("2026-01-01", 100)), "usage:u1": usage(days("2026-01-01", 10)) });
    const res = await recapRoute.request("/g/ABC123/2026", { headers: { "Accept-Language": "zh-CN" } }, env, ctx);
    expect(res.headers.get("Vary")).toBe("Accept-Language, Cookie");
    const zh = await res.text();
    expect(zh).toContain('<html lang="zh-CN"');
    expect(zh).toContain("扫码加入");
    expect(zh).toContain('href="/u/u0/2026?g=ABC123"');
    expect(await (await get("/g/ABC123/2026?lang=zh", env)).text()).toContain('href="/u/u0/2026?g=ABC123&amp;lang=zh"');
  });

  it("keeps a private member's image out of shared caches, even when it was already drawn", async () => {
    const drawn = new Response("png", { headers: { "Cache-Control": "public, max-age=3600" } });
    vi.stubGlobal("caches", { default: { match: async () => drawn.clone(), put: async () => {} } });
    const cacheControl = async (path: string, env: Env) => (await get(path, env)).headers.get("Cache-Control");
    expect(await cacheControl("/u/ann/2026/poster.png?g=ABC123", people())).toBe("private, no-store");
    expect(await cacheControl("/u/ann/2026/poster.png?g=ABC123&c=aurora", people())).toBe("private, no-store");
    expect(await cacheControl("/u/ann/2026/poster.png?lang=en", people(["u0"]))).toBe("public, max-age=3600");
    vi.unstubAllGlobals();
  });
});

describe("share images", () => {
  const here = (import.meta as unknown as { url: string }).url;
  const recap = buildGroupRecap([
    member(HOSTILE, days("2026-01-01", 200)),
    member("王小明", days("2026-05-01", 40, { totalTokens: 9_000_000 })),
  ], YEAR, NOW);
  const invite = "https://ccclub.dev/invite/ABC123";
  const stories = [
    groupStory(recap, HOSTILE, COPY.en),
    personStory(recap, 0, HOSTILE, COPY.en),
    personStory(buildGroupRecap([member("Ann", days("2026-12-25", 1))], YEAR, NOW), 0, "", COPY.en),
  ];

  const art = (look = LOOKS[0]) => ({ look, text: LATIN_TEXT, ground: "" });
  /** The weekday 2026 begins on. */
  const THURSDAY = 4;

  it("escape names and never print an amount of money", () => {
    for (const { poster } of stories) {
      for (const svg of [posterSvg(poster, { url: invite, caption: ["Scan to join", HOSTILE] }, "Dawn Rose · 2026", THURSDAY, art()), previewSvg(poster, THURSDAY, art())]) {
        expect(svg).not.toContain("<script");
        expect(svg).not.toContain("$");
        expect(svg).not.toMatch(/NaN|undefined|Infinity/);
      }
    }
  });

  it("draw a figure apart from its unit, and no quote as wide as a character", () => {
    const { poster } = stories[2];
    const text: OgText = { fonts: [], fit: (s) => s };
    const drawn = (facts: Array<[string, string]>) => {
      const content = { ...poster, over: "Ann\u2019s 2026", facts };
      return [posterSvg(content, { url: invite, caption: ["", ""] }, "", THURSDAY, { ...art(), text }), previewSvg(content, THURSDAY, { ...art(), text })];
    };
    const [poster2, preview] = drawn([["313 天", "写了代码"], ["gpt-5.5", "陪你最久的模型"]]);
    for (const own of ["313", "天", "gpt-5.5"]) expect(poster2).toContain(`>${own}</text>`);
    for (const svg of [poster2, preview]) {
      expect(svg).toContain(">Ann's 2026</text>");
      expect(svg).not.toContain("\u2019");
    }
  });

  it("light the year's days in the look's colour, on the page's ground", () => {
    for (const look of LOOKS) {
      for (const svg of [posterSvg(stories[1].poster, { url: invite, caption: ["", ""] }, "", THURSDAY, art(look)), previewSvg(stories[1].poster, THURSDAY, art(look))]) {
        expect(svg).toContain(`fill="${look.tint}"`);
        expect(svg).toContain(`fill="${GROUND}"`);
        for (const other of LOOKS) if (other !== look) expect(svg).not.toContain(other.tint);
      }
    }
    expect(new Set(LOOKS.map(({ tint }) => tint)).size).toBe(LOOKS.length);
  });

  it("can be drawn by the reader's browser, on no ground and with every character kept", () => {
    const draft = posterDraft({ ...stories[2].poster, headline: "夜猫子" }, { url: invite, caption: ["扫码加入", "深夜小队"] }, "午夜蓝 · 2026", THURSDAY, LOOKS[0]);
    for (const own of ["夜猫子", "扫码加入", "深夜小队", "午夜蓝 · 2026"]) expect(draft).toContain(`>${own}</text>`);
    expect(draft).not.toMatch(/<image |<rect width="1080" height="1440"/);
    expect(draft).toContain(`fill="${LOOKS[0].tint}"`);
    // The picture itself still stands on the page's dark.
    expect(posterSvg(stories[2].poster, { url: invite, caption: ["", ""] }, "", THURSDAY, art())).toContain(`<rect width="1080" height="1440" fill="${GROUND}"/>`);
  });

  it("hand the renderer the bold Chinese font before the regular one", () => {
    // A headline's Chinese characters come from the first font that has them.
    expect(FACE_PATHS).toEqual([CJK_FONT_PATH, "/fonts/CCBody.ttf"]);
  });

  it("carry a code that scans, on the poster as drawn, in every look", async () => {
    await initWasm(readFileSync(createRequire(here).resolve("@resvg/resvg-wasm/index_bg.wasm")));
    const inter = readFileSync(new URL("./fonts/Inter-Bold.ttf", here).pathname);
    const cases = [
      ...LOOKS.map((look) => ({ look, poster: stories[0].poster, url: invite })),
      { look: LOOKS[0], poster: stories[1].poster, url: invite },
      { look: LOOKS[0], poster: stories[2].poster, url: "https://ccclub.dev" },
    ];
    for (const { look, poster, url } of cases) {
      const svg = posterSvg(poster, { url, caption: ["Scan to join", "Night owls"] }, "2026", THURSDAY, art(look));
      // Full size, and as small as a chat shows it.
      for (const width of [1080, 540]) {
        const image = new Resvg(svg, { fitTo: { mode: "width", value: width }, font: { fontBuffers: [inter], defaultFontFamily: "Inter" } }).render();
        expect([image.width, image.height]).toEqual([width, width * 4 / 3]);
        expect(jsQR(new Uint8ClampedArray(image.pixels), image.width, image.height)?.data).toBe(url);
      }
    }
  }, 60_000);
});

// ── CJK font ─────────────────────────────────────────────────

/** A font that is nothing but a format 4 cmap covering the given characters. */
function tinyFont(chars: string): Uint8Array {
  const codes = [...chars].map((ch) => ch.codePointAt(0)!).sort((a, b) => a - b).concat(0xffff);
  const n = codes.length;
  const view = new DataView(new ArrayBuffer(28 + 12 + 16 + n * 8));
  view.setUint16(4, 1);
  view.setUint32(12, 0x636d6170);
  view.setUint32(20, 28);
  view.setUint16(30, 1);
  view.setUint32(36, 12);
  const table = 40;
  view.setUint16(table, 4);
  view.setUint16(table + 6, n * 2);
  codes.forEach((code, i) => {
    view.setUint16(table + 14 + i * 2, code);
    view.setUint16(table + 16 + n * 2 + i * 2, code);
    view.setUint16(table + 16 + n * 4 + i * 2, (i + 1 - code) & 0xffff);
  });
  return new Uint8Array(view.buffer);
}

function assets(respond: () => Response | Promise<Response>): { fetcher: Fetcher; calls: string[] } {
  const calls: string[] = [];
  const fetcher = { fetch: async (url: string) => { calls.push(url); return respond(); } } as unknown as Fetcher;
  return { fetcher, calls };
}

describe("looks", () => {
  const poster = "/u/ann/2026/poster.png?g=ABC123";
  const env = () => fakeEnv({
    "slug:ann": "u0",
    "group:ABC123": group(["Ann", "Bo"]),
    "usage:u0": usage(days("2026-01-01", 100)),
    "usage:u1": usage(days("2026-01-01", 100)),
  }).env;
  /** The address each image is cached under. */
  const cachedAs = async (...paths: string[]) => {
    const keys: string[] = [];
    vi.stubGlobal("caches", { default: { match: async (request: Request) => { keys.push(new URL(request.url).pathname); return new Response("png"); } } });
    const shared = env();
    for (const path of paths) await get(path, shared);
    vi.unstubAllGlobals();
    return keys;
  };
  /** The look of a person active at noon UTC, whose inferred clock puts that at 5 pm. */
  const own = "dusk";

  it("go by the hour of day", () => {
    const at = Array.from({ length: 24 }, (_, hour) => lookAt(hour).key);
    expect(at).toEqual([
      "midnight", "midnight", "aurora", "aurora", "aurora", "dawn", "dawn", "dawn", "morning", "morning", "morning", "noon",
      "noon", "noon", "afternoon", "afternoon", "afternoon", "dusk", "dusk", "dusk", "evening", "evening", "evening", "midnight",
    ]);
    for (const { look } of [COPY.zh, COPY.en]) expect(Object.keys(look)).toEqual(LOOKS.map(({ key }) => key));
  });

  it("are picked by id for whoever has no usual hour, and stay the same", () => {
    expect(lookOf("u0", null)).toBe(lookOf("u0", null));
    expect(lookOf("u0", 6).key).toBe("dawn");
    expect(new Set(Array.from({ length: 200 }, (_, i) => lookOf(`user-${i}`, null))).size).toBe(LOOKS.length);
  });

  it("follow the hour the poster prints, for a person and for a group", () => {
    const at = (name: string, hour: number, count: number) =>
      member(name, days("2026-01-01", count).map((b) => block(Date.parse(b.blockStart) + (hour - 12) * 3_600_000)));
    const members = [at("Ann", 12, 60), at("Bo", 12, 50), at("Cy", 14, 100), at("Di", 3, 10)];
    const recap = buildGroupRecap(members, YEAR, NOW);
    const poster = (name: string, r = recap) => personStory(r, r.members.findIndex((m) => m.name === name), "G", COPY.en).poster;
    const { hour, facts } = poster("Cy");
    expect(facts).toContainEqual([COPY.en.hour(hour!), "usual hour"]);
    // Ten days make no habit, neither for the member nor for the group.
    expect(poster("Di").hour).toBeNull();
    const group = (r = recap) => groupStory(r, "G", COPY.en).poster.hour;
    expect(group()).toBe(localHours(recap.members.find((m) => m.name === "Ann")!.recap, recap.clock)!.indexOf(60));
    expect(group(buildGroupRecap(members.slice(3), YEAR, NOW))).toBeNull();
  });

  it("belong to the person, whatever the language, and change with ?c=", async () => {
    const [en, zh, asked, unknown] = await cachedAs(`${poster}&lang=en`, `${poster}&lang=zh`, `${poster}&lang=en&c=aurora`, `${poster}&lang=en&c=%22%3E%3Cscript%3E`);
    expect(en).toContain(`/${own}/`);
    expect(zh).toContain(`/${own}/`);
    expect(asked).toBe(en.replace(`/${own}/`, "/aurora/"));
    expect(unknown).toBe(en);
  });

  it("are explained on the page, unless no hour of theirs decided it", async () => {
    const page = async (query = "", values = env()) => (await get(`/u/ann/2026?g=ABC123&lang=en${query}`, values)).text();
    const mine = await page();
    expect(mine).toMatch(/<p class="why"><span>Your 2026 is Dusk Violet:<\/span> <span>you code most often around 5\u00a0pm\.<\/span><\/p>/);
    expect(mine).toContain('<img src="/u/ann/2026/poster.png?g=ABC123&amp;lang=en&amp;v=6" ');
    // The page is in the colour its images are in.
    expect(mine).toContain(`style="--accent:${LOOKS.find(({ key }) => key === own)!.tint}"`);
    expect(await page("&c=nope")).toBe(mine);
    expect(await page(`&c=${own}`)).toBe(mine);
    const asked = await page("&c=aurora");
    expect(asked).toContain(`style="--accent:${LOOKS.find(({ key }) => key === "aurora")!.tint}"`);
    expect(asked).toContain('<img src="/u/ann/2026/poster.png?g=ABC123&amp;lang=en&amp;c=aurora&amp;v=6" ');
    expect(asked).toContain('/u/ann/2026/og.png?g=ABC123&amp;lang=en&amp;c=aurora&amp;v=6"');
    expect(asked).not.toContain('class="why"');
    expect(await (await get("/g/ABC123/2026?lang=zh", env())).text()).toMatch(/你们的年度色是晚霞紫：<\/span><span>这个群最常在下午/);
    const sparse = fakeEnv({ "slug:ann": "u0", "group:ABC123": group(["Ann"]), "usage:u0": usage(days("2026-01-01", 5)) }).env;
    expect(await page("", sparse)).not.toContain('class="why"');
  });

  it("fetch their ground once, and do without one that cannot be had", async () => {
    const [first, second, third] = LOOKS;
    const jpeg = assets(() => new Response(new Uint8Array([255, 216, 255])));
    expect(await groundFor(first, "night", jpeg.fetcher)).toBe("data:image/jpeg;base64,/9j/");
    expect(await groundFor(first, "night", jpeg.fetcher)).toBe("data:image/jpeg;base64,/9j/");
    expect(jpeg.calls).toEqual([`https://assets.local/recap/night-${first.key}.jpg`]);

    const missing = assets(() => new Response("", { status: 404 }));
    expect([await groundFor(second, "night-wide", missing.fetcher), await groundFor(second, "night-wide", missing.fetcher)]).toEqual(["", ""]);
    expect(missing.calls).toHaveLength(1);
    // A failure that may pass is tried again.
    expect(await groundFor(third, "night", assets(() => { throw new Error("offline"); }).fetcher)).toBe("");
    expect(await groundFor(third, "night", jpeg.fetcher)).not.toBe("");
    expect(await groundFor(first, "night", undefined)).toBe("");
  });

  it("tell a quantity from a name with a number in it", () => {
    expect(quantity("313 天")).toEqual({ before: "", figure: "313", after: "天" });
    expect(quantity("下午\u00a03\u00a0点")).toEqual({ before: "下午", figure: "3", after: "点" });
    expect(quantity("第\u00a02")).toEqual({ before: "第", figure: "2", after: "" });
    expect(quantity("306.9B")).toEqual({ before: "", figure: "306.9B", after: "" });
    expect(quantity("16 : 8")).toEqual({ before: "", figure: "16 : 8", after: "" });
    for (const word of ["gpt-5.5", "虎王2号", "claude-opus-5-5", "2nd", "Ann", "user052"]) expect(quantity(word)).toBeNull();
  });
});

describe("headlines", () => {
  it("break evenly, and never before a closing mark", () => {
    expect(headlineLines("深夜炼丹互助小队")).toEqual(["深夜炼丹", "互助小队"]);
    expect(headlineLines("今天也在写代码，明天再说")).toEqual(["今天也在写代码，", "明天再说"]);
  });
});

describe("CJK text", () => {
  it("reads which characters a font has, and nothing from a broken file", () => {
    expect(fontCoverage(tinyFont("小王"))).toEqual(new Set(["小", "王"].map((ch) => ch.codePointAt(0)!)));
    expect(fontCoverage(new Uint8Array(3)).size).toBe(0);
    expect(fontCoverage(new TextEncoder().encode("<!DOCTYPE html><title>Not found</title>")).size).toBe(0);
  });

  it("fetches the font only for strings that need it", async () => {
    const { fetcher, calls } = assets(() => new Response(tinyFont("小王")));
    expect(needsCjk(["Zoë", "Юрий"])).toBe(false);
    expect(await ogTextFor(["Zoë"], fetcher)).toBe(LATIN_TEXT);
    expect(calls).toHaveLength(0);
    const text = await ogTextFor(["小王"], fetcher);
    expect(calls).toHaveLength(1);
    expect(text.fonts).toHaveLength(1);
    expect(text.fit("小王 & Zoë 🦊", "x")).toBe("小王 & Zoë");
    expect(text.fit("🦊", "x")).toBe("x");
  });

  it("falls back to Latin when the font cannot be had", async () => {
    const failing = [
      assets(() => new Response("no", { status: 404 })),
      assets(() => { throw new Error("offline"); }),
      assets(() => new Response("not a font")),
    ];
    for (const { fetcher } of failing) expect(await ogTextFor(["小王"], fetcher)).toBe(LATIN_TEXT);
    expect(await ogTextFor(["小王"], undefined)).toBe(LATIN_TEXT);
    expect(LATIN_TEXT.fit("小王 Lee", "x")).toBe("Lee");
  });

  it("adds the wider font to an image's own faces only for a character they lack", async () => {
    const calls: string[] = [];
    const fetcher = { fetch: async (url: string) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path === "/gone.ttf") return new Response("", { status: 404 });
      return new Response(tinyFont(path === CJK_FONT_PATH ? "小王龘" : "小王"));
    } } as unknown as Fetcher;
    expect((await ogTextIn(["/a.ttf", "/b.ttf"], ["小王", "Zoë 🦊"], fetcher)).fonts).toHaveLength(2);
    expect(calls).toEqual(["/a.ttf", "/b.ttf"]);
    const wider = await ogTextIn(["/a.ttf", "/gone.ttf"], ["小龘"], fetcher);
    expect(wider.fonts).toHaveLength(2);
    expect(wider.fit("小龘", "x")).toBe("小龘");
    expect(await ogTextIn(["/gone.ttf"], ["Ann"], fetcher)).toBe(LATIN_TEXT);
    expect(await ogTextIn(["/a.ttf"], ["小王"], undefined)).toBe(LATIN_TEXT);
  });

  it("cuts by width, where a CJK character counts double", () => {
    expect(fitEms("short", 10)).toBe("short");
    expect(fitEms("王".repeat(20), 10)).toBe(`${"王".repeat(9)}…`);
  });
});
