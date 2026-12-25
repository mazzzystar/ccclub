// Every word of the recap, in Chinese and English. Plain strings: whoever
// renders them escapes them.
import { AGENT_LABELS } from "@ccclub/shared";
import type { AgentSource } from "@ccclub/shared";
import { fmtTokensShort } from "./activity-core.js";
import type { LeadRun, Title } from "./recap-core.js";

export type Lang = "zh" | "en";

/** `?lang=` when it names one of the two, else whichever the browser ranks first, else English. */
export function recapLang(explicit: string | undefined, header: string | undefined): Lang {
  if (explicit === "zh" || explicit === "en") return explicit;
  const ranked = (header ?? "").split(",").map((part) => {
    const [tag, q] = part.trim().toLowerCase().split(";q=");
    return { lang: tag.split("-")[0], q: q ? parseFloat(q) || 0 : 1 };
  }).sort((a, b) => b.q - a.q);
  const first = ranked.find(({ lang, q }) => q > 0 && (lang === "zh" || lang === "en"));
  return first?.lang === "zh" ? "zh" : "en";
}

export function agentName(source: AgentSource): string {
  return source === "claude" ? "Claude Code" : AGENT_LABELS[source];
}

export function usd(n: number): string {
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (n > 0 && n < 100) return `$${n.toFixed(2)}`;
  return `$${Math.round(n).toLocaleString("en-US")}`;
}

const count = (n: number) => n.toLocaleString("en-US");
const tokens = fmtTokensShort;

// Dates and hours stay on one line.
const NBSP = "\u00a0";
const MONTHS_EN = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export interface Copy {
  tag: string;
  other: { lang: Lang; label: string };
  date(ms: number): string;
  hour(hour: number): string;
  names(names: string[]): string;
  month(month: number): string;
  lead(runs: LeadRun[]): string;
  /** Which model led when. */
  relay(runs: LeadRun<string>[]): string;
  titleName: Record<Title["id"], string>;
  /** `date` is the already written date of a rookie's first day; `group` is "" outside one. */
  titleWhy(title: Title, ctx: { group: string; date: string }): string;
  person: {
    cover(name: string): [string, string];
    days: { label: string; unit(n: number): string; body(streak: number, since: string): string };
    wins: { label: string; unit(n: number): string; body(days: number, weeks: number, group: string): string };
    weekWins: { label: string; unit(n: number): string; body(group: string): string };
    best: { label: string; rank(n: number): string; miss(date: string, gap: string): string; body(date: string, field: number, group: string): string };
    peak: { label: string; body(peakTokens: number, cost: number): string };
    agent: { label: string; body(days: number, lead: string, only: boolean): string };
    /** `current` is the model they are on now, `longest` the one used on the most days. */
    model: { label: string; body(changes: number, current: string, longest: string, days: number): string };
    hour: { label: string; body(hour: number, days: number): string; note: string };
    total: { label: string; unit: string; body(cost: number, turns: number): string };
    title: string;
  };
  group: {
    cover(name: string): [string, string];
    coverBody(people: number, days: number): string;
    champion: { label: string; body(days: number, next: string, nextDays: number): string };
    reign: { label: string; body(days: number, from: string, to: string): string };
    peak: { label: string; body(date: string, peakTokens: number, cost: number): string };
    attendance: { label: string; body(days: number, streak: number): string };
    owl: { label: string; body(days: number, hour: string, lark: string, larkHour: string): string };
    camps: { label: string; body(camps: Array<[string, number]>, lead: string): string; note: string };
    relay: { label: string; hero(changes: number): string; unchanged: string };
    /** `example` is "" when two members share it. */
    pioneer: { label: string; body(models: number, example: string, date: string): string };
    total: { label: string; body(cost: number, covered: number, elapsed: number): string };
    everyone: string;
  };
  alone: { label: string; hero: string; body: string };
  facts: {
    days(n: number): [string, string];
    wins(n: number): [string, string];
    weekWins(n: number): [string, string];
    best(rank: string): [string, string];
    streak(n: number): [string, string];
    peak(peakTokens: number, date: string): [string, string];
    agent(name: string, days: number): [string, string];
    model(name: string): [string, string];
    hour(hour: string): [string, string];
    tried(n: number): [string, string];
    total(tokens: number): [string, string];
    champion(days: number): string;
    reign(days: number): string;
    attendance(days: number): string;
    owl(hour: string): string;
    groupPeak(peakTokens: number): string;
    pioneer(models: number): string;
    relay: string;
    relayUnchanged: string;
    /** The label under a score, or under the one agent everybody uses. */
    camps(names: string[]): string;
    covered(n: number): [string, string];
    groupLine(days: number, total: number): string;
    groupOver(people: number): string;
  };
  /** The images' looks, by key. */
  look: Record<string, string>;
  /** Why the images have the look they do: the hour one person, or the group, codes at most. */
  lookWhy(look: string, hour: number, group: boolean): string;
  end: {
    save: string;
    copy: string;
    copied: string;
    scanJoin: string;
    scanJoinBody: string;
    scanSite: string;
    scanSiteBody: string;
    /** Around the command that makes a profile public. */
    privateNote(name: string): [string, string];
  };
  empty: { noGroup: [string, string]; quietGroup: string; quietPerson: string };
}

const zhHour = (hour: number): string => {
  const part = hour < 6 ? "凌晨" : hour < 9 ? "早上" : hour < 12 ? "上午" : hour === 12 ? "中午" : hour < 18 ? "下午" : "晚上";
  return hour === 0 ? `半夜${NBSP}12${NBSP}点` : `${part}${NBSP}${hour > 12 ? hour - 12 : hour}${NBSP}点`;
};

const zh: Copy = {
  tag: "zh-CN",
  other: { lang: "en", label: "English" },
  date: (ms) => `${new Date(ms).getUTCMonth() + 1}${NBSP}月${NBSP}${new Date(ms).getUTCDate()}${NBSP}日`,
  hour: zhHour,
  names: (names) => names.join(" 和 "),
  month: (month) => `${month + 1}`,
  lead(runs) {
    if (runs.length < 2) return "";
    if (runs.length > 3) return `主力换了 ${runs.length - 1} 次，最后是 ${agentName(runs[runs.length - 1].source)}。`;
    const phrases = runs.map(({ source, from, to, reach }) => {
      const name = agentName(source);
      if (reach === "since") return `${from + 1} 月起是 ${name}`;
      return from === to ? `${from + 1} 月是 ${name}` : `${from + 1} 到 ${to + 1} 月是 ${name}`;
    });
    return `${phrases.join("，")}。`;
  },
  relay: (runs) => `${runs.map(({ source, from, to, reach }) => {
    if (reach === "since") return `${from + 1}${NBSP}月起 ${source}`;
    return from === to ? `${from + 1}${NBSP}月 ${source}` : `${from + 1}${NBSP}到${NBSP}${to + 1}${NBSP}月 ${source}`;
  }).join("，")}。`,
  titleName: {
    grinder: "卷王", pioneer: "尝鲜王", marathon: "马拉松选手", rookie: "新人", owl: "夜猫子", lark: "早鸟", weekend: "周末战士", daily: "劳模",
    burst: "爆发型选手", collector: "模型收藏家", switcher: "跳槽选手", loyal: "死忠粉", steady: "细水长流",
  },
  titleWhy(title, { group, date }) {
    switch (title.id) {
      case "grinder": return `${count(title.days)} 天第一，${group ? `${group} 里` : "全组"}最多。`;
      case "pioneer": return `${title.models} 个新模型，全组第一个用上。`;
      case "marathon": return `连续 ${title.days} 天没断过${title.inGroup ? "，全组最长" : ""}。`;
      case "rookie": return `${date}才来，好戏在明年。`;
      case "owl": return `有 ${title.days} 天，${zhHour(title.hour)}还在写。`;
      case "lark": return `有 ${title.days} 天，${zhHour(title.hour)}就开工了。`;
      case "weekend": return `写代码的日子里，${title.percent}% 是周末。`;
      case "daily": return `${title.of} 天里来了 ${title.days} 天。`;
      case "burst": return `最猛的一天，花掉平时的 ${count(title.times)} 倍。`;
      case "collector": return `今年试过 ${title.models} 个模型。`;
      case "switcher": return `年初是 ${agentName(title.from)}，后来换成了 ${agentName(title.to)}。`;
      case "loyal": return title.days === title.of ? `${title.of} 天，天天都是 ${agentName(title.source)}。` : `${title.of} 天里有 ${title.days} 天是 ${agentName(title.source)}。`;
      case "steady": return `写了 ${title.days} 天，不紧不慢。`;
    }
  },
  person: {
    cover: (name) => [name, "的 2026"],
    days: {
      label: "今年你写了",
      unit: () => "天",
      body: (streak, since) => [
        since ? `${since}才入场` : "",
        streak >= 3 ? `最长连续 ${streak} 天没断过` : "每一天都算数",
      ].filter(Boolean).join("，") + "。",
    },
    wins: {
      label: "登顶",
      unit: () => "次",
      body: (days, weeks, group) => `在 ${group} 拿过 ${days} 天第一${weeks ? `，还有 ${weeks} 个周冠军` : ""}。`,
    },
    weekWins: { label: "周冠军", unit: () => "次", body: (group) => `没拿过单日第一，但按整周算，${group} 里数你最多。` },
    best: {
      label: "最高名次",
      rank: (n) => `第${NBSP}${n}`,
      miss: (date, gap) => `${date}，离第一只差 ${gap}。`,
      body: (date, field, group) => `${date}，${group} 那天有 ${field} 个人在写。`,
    },
    peak: { label: "最猛的一天", body: (t, cost) => `一天 ${tokens(t)} token${cost >= 0.01 ? `，按 API 价是 ${usd(cost)}` : ""}。` },
    agent: {
      label: "你的主力",
      body: (days, lead, only) => (only ? `${days} 天，没看过别人一眼。` : `陪了你 ${days} 天。${lead}`),
    },
    model: {
      label: "你的模型",
      body: (changes, current, longest, days) => {
        const start = changes ? `今年换过 ${changes} 次主力` : "今年没换过主力";
        if (current !== longest) return `${start}，陪你最久的是 ${longest}，${days} 天。`;
        return changes ? `${start}，陪你最久的也是它，${days} 天。` : `${start}，陪了你 ${days} 天。`;
      },
    },
    hour: {
      label: "你的时间",
      body: (hour, days) => (hour < 5 ? `有 ${days} 天，这个点你还没睡。`
        : hour < 9 ? `有 ${days} 天，这个点你已经开工。`
        : hour < 18 ? `有 ${days} 天，这个点你都在写。`
        : `有 ${days} 天，这个点你还在写。`),
      note: "时区按作息推算",
    },
    total: {
      label: "全年",
      unit: "token",
      body: (cost, turns) => `按 API 价是 ${usd(cost)}，不过多数人付的是包月。${turns >= 100 ? `你和 agent 来回了 ${count(turns)} 轮。` : ""}`,
    },
    title: "你的 2026 称号",
  },
  group: {
    cover: (name) => [name, "2026"],
    coverBody: (people, days) => `${people} 个人，一共写了 ${count(days)} 天。`,
    champion: {
      label: "卷王",
      body: (days, next, nextDays) => `拿了 ${days} 天第一。${next ? `${next} 第二，${nextDays} 天。` : ""}`,
    },
    reign: { label: "最长连庄", body: (days, from, to) => `连着 ${days} 天第一，从 ${from}到 ${to}。` },
    peak: { label: "全组最猛的一天", body: (date, t, cost) => `${date}，一个人 ${tokens(t)} token${cost >= 0.01 ? `，按 API 价是 ${usd(cost)}` : ""}。` },
    attendance: { label: "出勤王", body: (days, streak) => `来了 ${days} 天${streak >= 3 ? `，最长连续 ${streak} 天` : ""}。` },
    owl: {
      label: "夜猫子",
      body: (days, hour, lark, larkHour) => `有 ${days} 天，${hour}还在写。${lark ? `${lark} ${larkHour}就开工了。` : ""}`,
    },
    camps: {
      label: "阵营",
      body: (camps, lead) => (camps.length === 1
        ? `全员主力都是 ${camps[0][0]}，没有第二个阵营。`
        : `${camps.map(([name, n]) => `${name} ${n} 人`).join("，")}。${lead}`),
      note: "每个月的编码天数，按主力分",
    },
    relay: { label: "模型接力", hero: (changes) => `换了${NBSP}${changes}${NBSP}代`, unchanged: "从头领到尾，没换过手。" },
    pioneer: {
      label: "尝鲜王",
      body: (models, example, date) => `${models} 个新模型，全组第一个用上。${example ? `比如 ${example}，${date}。` : ""}`,
    },
    total: {
      label: "加起来",
      body: (cost, covered, elapsed) => `按 API 价是 ${usd(cost)}，不过多数人付的是包月。${covered === elapsed ? "天天有人在写。" : `${elapsed} 天里，${covered} 天有人在写。`}`,
    },
    everyone: "每个人",
  },
  alone: { label: "全组排名", hero: `第${NBSP}1`, body: "一个人的榜，永远第一。叫个朋友来抢。" },
  facts: {
    days: (n) => [`${n} 天`, "写了代码"],
    wins: (n) => [`${n} 次`, "全组第一"],
    weekWins: (n) => [`${n} 次`, "周冠军"],
    best: (rank) => [rank, "最高名次"],
    streak: (n) => [`${n} 天`, "最长连续"],
    peak: (t, date) => [tokens(t), `最猛的一天 · ${date}`],
    agent: (name, days) => [name, `主力 · ${days} 天`],
    model: (name) => [name, "陪你最久的模型"],
    hour: (hour) => [hour, "最常写的时间"],
    tried: (n) => [`${n} 个`, "试过的模型"],
    total: (n) => [tokens(n), "全年 token"],
    champion: (days) => `卷王 · ${days} 天第一`,
    reign: (days) => `最长连庄 · ${days} 天`,
    attendance: (days) => `出勤王 · 来了 ${days} 天`,
    owl: (hour) => `夜猫子 · ${hour}还在写`,
    groupPeak: (t) => `最猛的一天 · ${tokens(t)}`,
    pioneer: (models) => `尝鲜王 · ${models} 个新模型`,
    relay: "模型接力",
    relayUnchanged: "模型接力 · 没换过手",
    camps: (names) => (names.length > 1 ? names.join(" 对 ") : "全员的主力"),
    covered: (n) => [`${n} 天`, "有人在写"],
    groupLine: (days, total) => `一共写了 ${count(days)} 天，${tokens(total)} token。`,
    groupOver: (people) => `${people} 个人的 2026`,
  },
  look: {
    dawn: "晨曦粉", morning: "日光金", noon: "晴空蓝", afternoon: "午后红",
    dusk: "晚霞紫", evening: "夜幕靛", midnight: "午夜蓝", aurora: "极光绿",
  },
  lookWhy: (look, hour, group) => (group
    ? `你们的年度色是${look}：这个群最常在${zhHour(hour)}写代码。`
    : `你的年度色是${look}：你最常在${zhHour(hour)}写代码。`),
  end: {
    save: "保存图片", copy: "复制链接", copied: "已复制",
    scanJoin: "扫码加入", scanJoinBody: "扫到的人都能进群看榜。",
    scanSite: "扫码看看", scanSiteBody: "你的一年，也在这里。",
    privateNote: (name) => [`只有和 ${name} 同群的人能打开这一页。想把链接发出去，先运行 `, "。"],
  },
  empty: {
    noGroup: ["没有这个群", "看看地址里的邀请码对不对。"],
    quietGroup: "今年还没有人同步过记录。",
    quietPerson: "今年还没有同步过记录。",
  },
};

const enHour = (hour: number): string => `${hour % 12 || 12}${NBSP}${hour < 12 ? "am" : "pm"}`;
const days = (n: number) => `${count(n)} ${n === 1 ? "day" : "days"}`;
const ordinal = (n: number) => {
  const teen = n % 100 >= 11 && n % 100 <= 13;
  return `${n}${teen ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th")}`;
};
const possessive = (name: string) => `${name}\u2019s`;

const en: Copy = {
  tag: "en",
  other: { lang: "zh", label: "中文" },
  date: (ms) => `${MONTHS_EN[new Date(ms).getUTCMonth()].slice(0, 3)}${NBSP}${new Date(ms).getUTCDate()}`,
  hour: enHour,
  names: (names) => names.join(" and "),
  month: (month) => MONTHS_EN[month].slice(0, 1),
  lead(runs) {
    if (runs.length < 2) return "";
    if (runs.length > 3) return `The lead changed ${runs.length - 1} times and ended with ${agentName(runs[runs.length - 1].source)}.`;
    const phrases = runs.map(({ source, from, to, reach }, i) => {
      const name = i === 0 ? `${agentName(source)} led` : agentName(source);
      if (reach === "until") return `${name} until ${MONTHS_EN[to]}`;
      if (reach === "since") return `${name} since ${MONTHS_EN[from]}`;
      return from === to ? `${name} in ${MONTHS_EN[from]}` : `${name} from ${MONTHS_EN[from]} to ${MONTHS_EN[to]}`;
    });
    return `${phrases.join(", ")}.`;
  },
  relay: (runs) => `${runs.map(({ source, from, to, reach }) => {
    if (reach === "until") return `${source} until ${MONTHS_EN[to]}`;
    if (reach === "since") return `${source} since ${MONTHS_EN[from]}`;
    return from === to ? `${source} in ${MONTHS_EN[from]}` : `${source} from ${MONTHS_EN[from]} to ${MONTHS_EN[to]}`;
  }).join(", ")}.`,
  titleName: {
    grinder: "Top Grinder", pioneer: "Early Adopter", marathon: "Marathoner", rookie: "Rookie", owl: "Night Owl", lark: "Early Bird", weekend: "Weekend Warrior",
    daily: "The Regular", burst: "Sprinter", collector: "Model Collector", switcher: "Free Agent", loyal: "True Believer", steady: "Slow Burner",
  },
  titleWhy(title, { group, date }) {
    switch (title.id) {
      case "grinder": return `${days(title.days)} in first place, the most in ${group || "the group"}.`;
      case "pioneer": return `First in the group onto ${title.models} new models.`;
      case "marathon": return `${title.days} days without a break${title.inGroup ? ", the longest in the group" : ""}.`;
      case "rookie": return `Arrived on ${date}. The good part is next year.`;
      case "owl": return `Still at it at ${enHour(title.hour)} on ${days(title.days)}.`;
      case "lark": return `Already at it by ${enHour(title.hour)} on ${days(title.days)}.`;
      case "weekend": return `${title.percent}% of the coding happened on a weekend.`;
      case "daily": return `Showed up on ${title.days} of ${title.of} days.`;
      case "burst": return `The biggest day cost ${count(title.times)} times a usual one.`;
      case "collector": return `Tried ${title.models} models this year.`;
      case "switcher": return `Started with ${agentName(title.from)}, moved on to ${agentName(title.to)}.`;
      case "loyal": return title.days === title.of ? `${days(title.of)}, all of them ${agentName(title.source)}.` : `${agentName(title.source)} on ${title.days} of ${title.of} days.`;
      case "steady": return `${days(title.days)}, no rush.`;
    }
  },
  person: {
    cover: (name) => [possessive(name), "2026"],
    days: {
      label: "This year you coded on",
      unit: (n) => (n === 1 ? "day" : "days"),
      body: (streak, since) => `${since ? `You started on ${since}. ` : ""}${streak >= 3 ? `The longest run was ${streak} days without a break.` : "Every one of them counts."}`,
    },
    wins: {
      label: "First place",
      unit: (n) => (n === 1 ? "time" : "times"),
      body: (n, weeks, group) => `${n === 1 ? "One day" : `${n} days`} on top of ${group}${weeks ? `, plus ${weeks} weekly ${weeks === 1 ? "win" : "wins"}` : ""}.`,
    },
    weekWins: {
      label: "Weekly wins",
      unit: (n) => (n === 1 ? "time" : "times"),
      body: (group) => `Never first on a single day, but over a whole week nobody in ${group} did more.`,
    },
    best: {
      label: "Best finish",
      rank: ordinal,
      miss: (date, gap) => `On ${date} you were ${gap} short of first.`,
      body: (date, field, group) => `On ${date}, with ${field} people coding in ${group}.`,
    },
    peak: { label: "Your biggest day", body: (t, cost) => `${tokens(t)} tokens in one day${cost >= 0.01 ? `, ${usd(cost)} at API prices` : ""}.` },
    agent: {
      label: "Your main agent",
      body: (n, lead, only) => (only ? `${days(n)}, and never looked at another.` : `With you on ${days(n)}. ${lead}`.trim()),
    },
    model: {
      label: "Your model",
      body: (changes, current, longest, n) => {
        const start = changes ? `Your main model changed ${changes === 1 ? "once" : `${changes} times`} this year.` : "Your main model never changed this year.";
        if (current !== longest) return `${start} ${longest} stayed longest, ${days(n)}.`;
        return changes ? `${start} This one stayed longest too, ${days(n)}.` : `${start} It was with you on ${days(n)}.`;
      },
    },
    hour: {
      label: "Your hour",
      body: (hour, n) => (hour < 5 ? `On ${days(n)} you were still up at this hour.`
        : hour < 9 ? `On ${days(n)} you had already started by now.`
        : `On ${days(n)} this is when you were coding.`),
      note: "Timezone inferred from activity",
    },
    total: {
      label: "The whole year",
      unit: "tokens",
      body: (cost, turns) => `${usd(cost)} at API prices, though most people pay a flat subscription.${turns >= 100 ? ` ${count(turns)} turns with your agents.` : ""}`,
    },
    title: "Your title for 2026",
  },
  group: {
    cover: (name) => [name, "2026"],
    coverBody: (people, n) => `${people} people, ${days(n)} of coding between them.`,
    champion: {
      label: "Top grinder",
      body: (n, next, nextDays) => `First on ${days(n)}.${next ? ` ${next} came next with ${nextDays}.` : ""}`,
    },
    reign: { label: "Longest reign", body: (n, from, to) => `First for ${n} days straight, ${from} to ${to}.` },
    peak: { label: "Biggest single day", body: (date, t, cost) => `${date}: ${tokens(t)} tokens from one person${cost >= 0.01 ? `, ${usd(cost)} at API prices` : ""}.` },
    attendance: { label: "Best attendance", body: (n, streak) => `Showed up on ${days(n)}${streak >= 3 ? `, ${streak} of them in a row` : ""}.` },
    owl: {
      label: "Night owl",
      body: (n, hour, lark, larkHour) => `Still at it at ${hour} on ${days(n)}.${lark ? ` ${lark} starts at ${larkHour}.` : ""}`,
    },
    camps: {
      label: "Camps",
      body: (camps, lead) => (camps.length === 1
        ? `${camps[0][0]} is everyone\u2019s main agent. There is no second camp.`
        : `${camps.map(([name, n]) => `${name} ${n}`).join(", ")}. ${lead}`.trim()),
      note: "Coding days each month, by main agent",
    },
    relay: {
      label: "Model relay",
      hero: (changes) => `${changes}${NBSP}${changes === 1 ? "handover" : "handovers"}`,
      unchanged: "In the lead from start to finish.",
    },
    pioneer: {
      label: "Early adopter",
      body: (models, example, date) => `First in the group onto ${models} new models.${example ? ` One was ${example}, on ${date}.` : ""}`,
    },
    total: {
      label: "All together",
      body: (cost, covered, elapsed) => `${usd(cost)} at API prices, though most people pay a flat subscription. ${covered === elapsed ? "Someone was coding every single day." : `Someone was coding on ${covered} of ${elapsed} days.`}`,
    },
    everyone: "Everyone",
  },
  alone: { label: "Your place in the group", hero: "1st", body: "A board of one is always first. Invite a friend to make it harder." },
  facts: {
    days: (n) => [days(n), "of coding"],
    wins: (n) => [n === 1 ? "Once" : `${n} times`, "first in the group"],
    weekWins: (n) => [n === 1 ? "Once" : `${n} times`, "first over a week"],
    best: (rank) => [rank, "best finish"],
    streak: (n) => [days(n), "longest run"],
    peak: (t, date) => [tokens(t), `biggest day · ${date}`],
    agent: (name, n) => [name, `main agent · ${days(n)}`],
    model: (name) => [name, "longest-serving model"],
    hour: (hour) => [hour, "usual hour"],
    tried: (n) => [`${n} models`, "tried this year"],
    total: (n) => [tokens(n), "tokens all year"],
    champion: (n) => `top grinder · ${days(n)}`,
    reign: (n) => `longest reign · ${days(n)}`,
    attendance: (n) => `attendance · ${days(n)}`,
    owl: (hour) => `night owl · up at ${hour}`,
    groupPeak: (t) => `biggest day · ${tokens(t)}`,
    pioneer: (models) => `early adopter · ${models} models`,
    relay: "model relay",
    relayUnchanged: "led all year",
    camps: (names) => (names.length > 1 ? names.join(" vs ") : "everyone\u2019s main agent"),
    covered: (n) => [days(n), "with someone coding"],
    groupLine: (n, total) => `${days(n)} of coding, ${tokens(total)} tokens.`,
    groupOver: (people) => `2026, all ${people} of us`,
  },
  look: {
    dawn: "Dawn Rose", morning: "Morning Gold", noon: "Noon Blue", afternoon: "Afternoon Red",
    dusk: "Dusk Violet", evening: "Evening Indigo", midnight: "Midnight Blue", aurora: "Aurora Green",
  },
  lookWhy: (look, hour, group) => (group
    ? `This group\u2019s 2026 is ${look}: most of its coding happens around ${enHour(hour)}.`
    : `Your 2026 is ${look}: you code most often around ${enHour(hour)}.`),
  end: {
    save: "Save image", copy: "Copy link", copied: "Copied",
    scanJoin: "Scan to join", scanJoinBody: "Anyone who scans this can join and see the board.",
    scanSite: "Scan to visit", scanSiteBody: "Your year could be here too.",
    privateNote: (name) => [`Only people who share a group with ${name} can open this page. To send the link around, run `, " first."],
  },
  empty: {
    noGroup: ["No such group", "Check the code in the address."],
    quietGroup: "Nobody here has synced any activity from this year.",
    quietPerson: "No activity from this year has been synced.",
  },
};

export const COPY: Record<Lang, Copy> = { zh, en };
