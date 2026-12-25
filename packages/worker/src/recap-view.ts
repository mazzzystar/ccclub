// Everything a recap looks like: the page, its chart, and its share images.
import { html, raw } from "hono/html";
import type { AgentSource } from "@ccclub/shared";
import { fmtTokensShort } from "./activity-core.js";
import { svgEsc } from "./og-text.js";
import { fitEms, textEms } from "./og-cjk.js";
import type { OgText } from "./og-cjk.js";
import {
  MIN_RUN, agentLabel, agentOnDay, dayLabel, groupText, isSingleAgent, isThinMonth, leadSentence, memberSpan, memberText, peopleCount, periodDays,
  periodMonths, plural, runLength, sinceLabel,
} from "./recap-core.js";
import type { GroupRecap, MemberRecap, MonthMix, RecapPeriod } from "./recap-core.js";

type Html = ReturnType<typeof html>;

// Three hues are as many as stay apart for every kind of colour vision on
// this background at one pixel per day, so the long tail shares a grey.
const AGENT_COLORS: Partial<Record<AgentSource, string>> = {
  claude: "#d97757",
  codex: "#6c83ee",
  opencode: "#2f9f6b",
};
const OTHER_COLOR = "#8f8880";
const TRACK = "#25211e";

function colorOf(source: AgentSource): string {
  return AGENT_COLORS[source] ?? OTHER_COLOR;
}

/** Legend entries in fixed colour order; the grey names its agent when it only stands for one. */
function legendOf(mix: MonthMix[]): Array<{ color: string; label: string; days: number }> {
  const days = new Map<AgentSource, number>();
  for (const month of mix) for (const share of month.shares) days.set(share.source, (days.get(share.source) ?? 0) + share.days);
  const known = (Object.keys(AGENT_COLORS) as AgentSource[]).filter((source) => days.has(source));
  const others = [...days.keys()].filter((source) => !AGENT_COLORS[source]);
  const entries = known.map((source) => ({ color: colorOf(source), label: agentLabel(source), days: days.get(source)! }));
  if (others.length > 0) {
    entries.push({
      color: OTHER_COLOR,
      label: others.length === 1 ? agentLabel(others[0]) : "Other agents",
      days: others.reduce((sum, source) => sum + days.get(source)!, 0),
    });
  }
  return entries;
}

function fmtUsd(n: number): string {
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  return `$${Math.round(n).toLocaleString("en-US")}`;
}

function mainAgent(recap: MemberRecap): AgentSource {
  return recap.agents[0].source;
}

// ── The weave: one row per member, one column per day ────────

/**
 * Paths for every member's year, in units of one day by one row. One path per
 * colour: ninety people by a year is some thirty thousand cells, which as
 * separate elements would be slower to render than the rest of the image.
 */
function weavePaths(recap: GroupRecap, gap: number): string {
  const paths = new Map<string, string>();
  const add = (color: string, x: number, y: number, width: number) =>
    paths.set(color, `${paths.get(color) ?? ""}M${x} ${y}h${width}v${1 - gap}h-${width}z`);

  recap.members.forEach(({ recap: member }, y) => {
    // The track starts where the member's history does, so a short row reads
    // as someone who arrived later and not as someone who was idle.
    add(TRACK, member.firstDay, y, recap.elapsed - member.firstDay);
    let from = member.firstDay;
    let color: string | null = null;
    for (let day = member.firstDay; day <= recap.elapsed; day++) {
      const source = day < recap.elapsed ? agentOnDay(member, day) : null;
      const next = source ? colorOf(source) : null;
      if (next === color) continue;
      if (color) add(color, from, y, day - from);
      from = day;
      color = next;
    }
  });
  return [...paths].map(([color, d]) => `<path fill="${color}" d="${d}"/>`).join("");
}

/** Groups up to this size get their names beside the rows. */
const NAMED_ROWS = 16;

function weaveFigure(recap: GroupRecap): Html {
  const total = periodDays(recap.period);
  const rows = recap.members.length;
  const named = rows <= NAMED_ROWS;
  const rowHeight = named ? 24 : rows <= 45 ? 8 : 5;
  const titles = named ? "" : recap.members
    .map(({ name, recap: member }, y) => `<rect y="${y}" width="${total}" height="1" fill="transparent"><title>${svgEsc(name)}, ${plural(member.activeDays, "day")}</title></rect>`)
    .join("");
  const svg = `<svg viewBox="0 0 ${total} ${rows}" preserveAspectRatio="none" style="height:${rows * rowHeight}px" role="img" aria-label="Active days for ${peopleCount(rows)}, coloured by agent">${weavePaths(recap, named ? 0.3 : 0.2)}${titles}</svg>`;
  return html`<div class="weave${named ? " named" : ""}">
      ${named ? html`<ol class="weave-names">${recap.members.map(({ name }) => html`<li>${name}</li>`)}</ol>` : ""}
      <div class="weave-plot">
        ${raw(svg)}
        ${mixBand(recap)}
      </div>
    </div>`;
}

/** Month labels and each month's split, on the same horizontal scale as the rows above. */
function mixBand(recap: GroupRecap): Html {
  const months = recap.mix.map((month) => {
    const segments = legendOf([month]).map((entry) => ({ ...entry, share: entry.days / month.total }));
    const lead = [...segments].sort((a, b) => b.days - a.days)[0];
    return { month, segments, lead };
  });
  return html`<div class="months">${recap.mix.map((month) => html`<span style="flex-grow:${month.span}">${month.short}</span>`)}</div>
        ${isSingleAgent(recap.mix) ? "" : html`<div class="mix">${months.map(({ month, segments, lead }) => html`<div class="mix-month${month.total && isThinMonth(month, recap.mix) ? " thin" : ""}" style="flex-grow:${month.span}"
          title="${month.name}: ${segments.length ? segments.map((s) => `${s.label} ${Math.round(s.share * 100)}%`).join(", ") : "no activity"}">
          ${segments.map((s) => html`<i style="flex-grow:${s.days};background:${s.color}">${s === lead && segments.length > 1 && !isThinMonth(month, recap.mix) ? html`<b>${Math.round(s.share * 100)}</b>` : ""}</i>`)}
        </div>`)}</div>`}`;
}

/** How to read the chart, in as many sentences as it has parts. */
function chartNote(recap: GroupRecap, solo: boolean): string {
  const parts = [solo
    ? "One square per day, coloured by the agent used most, deeper on heavier days."
    : "One row per member, one column per day, coloured by the agent they used most. A row starts where that member’s history does."];
  if (!isSingleAgent(recap.mix)) parts.push("Below, each month’s days split by agent, in percent.");
  if (!isSingleAgent(recap.mix) && recap.mix.some((month) => month.total > 0 && isThinMonth(month, recap.mix))) {
    parts.push("Faded months have too few days to say much.");
  }
  return parts.join(" ");
}

function legendRow(mix: MonthMix[]): Html {
  return html`<ul class="legend">${legendOf(mix).map((entry) => html`<li><i style="background:${entry.color}"></i>${entry.label}</li>`)}</ul>`;
}

// ── The calendar: one person, one square per day ─────────────

/** Fill for one day of a person's calendar. */
function squareFill(recap: MemberRecap, day: number, peakLevel: number): string {
  const source = agentOnDay(recap, day);
  if (!source) return `fill="${day < recap.firstDay ? "#1f1c1a" : TRACK}"`;
  // Hue already says which agent, so magnitude is depth, measured against this
  // person's own heaviest day: it is their year, not a comparison.
  const level = parseInt(recap.dayLevels[day], 36) / Math.max(1, peakLevel);
  return `fill="${colorOf(source)}" fill-opacity="${(0.3 + 0.7 * level).toFixed(2)}"`;
}

function peakLevelOf(recap: MemberRecap): number {
  return Math.max(...[...recap.dayLevels].map((level) => parseInt(level, 36)));
}

/** Sunday-first weeks as columns, like the activity page. */
function weekSquares(recap: MemberRecap, period: RecapPeriod, elapsed: number, size: number, step: number): string {
  const offset = new Date(period.startMs).getUTCDay();
  const peakLevel = peakLevelOf(recap);
  let out = "";
  for (let day = 0; day < elapsed; day++) {
    const slot = day + offset;
    out += `<rect x="${(Math.floor(slot / 7) * step).toFixed(1)}" y="${((slot % 7) * step).toFixed(1)}" width="${size}" height="${size}" rx="${(size / 5).toFixed(1)}" ${squareFill(recap, day, peakLevel)}/>`;
  }
  return out;
}

/** Months as rows: a phone is too narrow for 53 columns anyone can read. */
function monthSquares(recap: MemberRecap, period: RecapPeriod, elapsed: number, size: number, step: number): string {
  const peakLevel = peakLevelOf(recap);
  let out = "";
  periodMonths(period).forEach((month, row) => {
    for (let day = month.from; day < Math.min(month.to, elapsed); day++) {
      out += `<rect x="${(day - month.from) * step}" y="${row * step}" width="${size}" height="${size}" rx="2" ${squareFill(recap, day, peakLevel)}/>`;
    }
  });
  return out;
}

function calendarFigure(recap: GroupRecap): Html {
  const member = recap.members[0].recap;
  const { period, elapsed } = recap;
  const label = `role="img" aria-label="${member.activeDays} active days"`;
  const step = 16;
  const weeks = `<svg class="weeks" viewBox="0 0 ${53 * step - 3} ${7 * step - 3}" ${label}>${weekSquares(member, period, elapsed, 13, step)}</svg>`;
  const months = periodMonths(period);
  const names = months.map((month, row) => `<text x="0" y="${row * 11 + 8}">${month.short}</text>`).join("");
  const rows = `<svg class="month-rows" viewBox="0 0 ${28 + 31 * 11 - 2} ${months.length * 11 - 2}" ${label}>${names}<g transform="translate(28 0)">${monthSquares(member, period, elapsed, 9, 11)}</g></svg>`;
  // The first column is a partial week; the band below starts where Jan 1 does.
  const inset = (new Date(period.startMs).getUTCDay() / 7 / 53) * 100;
  return html`${raw(weeks)}${raw(rows)}
      <div class="solo" style="--inset:${inset.toFixed(2)}%">${mixBand(recap)}</div>`;
}

// ── Page ─────────────────────────────────────────────────────

export interface RecapPage {
  title: string;
  /**
   * The address to pass on. Absent on a private member's recap, whose only
   * working address holds their group's invite code: the page then offers
   * nothing to share and says why.
   */
  url?: string;
  imageUrl: string;
  /** Shown beside the copied text when opening its link gives access to something. */
  linkNote?: string;
  avatarUrl?: string;
  /** Whether the title is the member's own name, as on a personal recap. */
  personal: boolean;
}

const LIST_LIMIT = 20;

export function recapPage(recap: GroupRecap, page: RecapPage): Html {
  const solo = recap.members.length === 1;
  const text = solo ? memberText(page.title, recap, page.url ?? "") : groupText(page.title, recap, page.url ?? "");
  const description = text.split("\n")[1];
  return shell({
    title: `${page.title}: ${recap.period.id} on ccclub`,
    description,
    page,
    body: html`
    <header>
      <p class="kicker">${recap.period.id} on ccclub</p>
      <h1>${page.avatarUrl ? html`<img class="avatar" src="${page.avatarUrl}" alt="" referrerpolicy="no-referrer" />` : ""}${page.title}</h1>
      ${solo ? soloLead(recap, page) : groupLead(recap)}
      <p class="price">At API prices that would be ${fmtUsd(recap.costUSD)}${solo ? "" : "; most members pay a flat subscription"}.</p>
    </header>

    <section>
      ${legendRow(recap.mix)}
      ${solo ? calendarFigure(recap) : weaveFigure(recap)}
      <p class="lead-line">${leadSentence(recap.mix)}</p>
      <p class="note">${chartNote(recap, solo)}</p>
    </section>

    ${solo ? soloFacts(recap) : awardList(recap)}
    ${solo ? "" : memberList(recap)}

    ${page.url ? shareSection(recap, page, text) : privateNote(page)}`,
  });
}

function shareSection(recap: GroupRecap, page: RecapPage, text: string): Html {
  return html`<section class="share">
      <h2>Share</h2>
      <img class="card" src="${new URL(page.imageUrl).pathname}" width="1200" height="630" loading="lazy" alt="${page.title}, ${recap.period.id} on ccclub" />
      <pre id="text">${text}</pre>
      <p class="actions"><button type="button" id="copy">Copy text</button><a href="${new URL(page.imageUrl).pathname}" download="ccclub-${recap.period.id}.png">Save image</a></p>
      ${page.linkNote ? html`<p class="note">${page.linkNote}</p>` : ""}
    </section>`;
}

function privateNote(page: RecapPage): Html {
  return html`<section>
      <p class="note">Only people who share a group with ${page.title} can open this page. If it is yours, <code>ccclub profile --public</code> makes it shareable.</p>
    </section>`;
}

function groupLead(recap: GroupRecap): Html {
  const late = recap.firstDay >= periodMonths(recap.period)[0].to;
  const span = recap.elapsed - (late ? recap.firstDay : 0);
  const since = late ? ` since ${dayLabel(recap.period, recap.firstDay)}` : "";
  const covered = recap.coveredDays === span ? html`<b>every day</b>` : html`on <b>${recap.coveredDays} of ${plural(span, "day")}</b>`;
  return html`<p class="lead"><b>${peopleCount(recap.members.length)}</b> coded on <b>${plural(recap.memberDays, "day")}</b> between them and used <b>${fmtTokensShort(recap.tokens)} tokens</b>. Someone was at it ${covered}${since}.</p>`;
}

function soloLead(recap: GroupRecap, page: RecapPage): Html {
  const { name, recap: member } = recap.members[0];
  return html`<p class="lead">${page.personal ? "Coded" : `${name} coded`} on <b>${member.activeDays} of ${plural(memberSpan(recap, member), "day")}</b>${sinceLabel(recap.period, member)}, up to <b>${member.longestStreak} in a row</b>, and used <b>${fmtTokensShort(member.tokens)} tokens</b>.</p>`;
}

function awardList(recap: GroupRecap): Html | "" {
  if (recap.awards.length === 0) return "";
  return html`<section>
      <h2>Standouts</h2>
      <dl class="awards${recap.awards.length === 4 ? " four" : ""}">${recap.awards.map((award) => html`<div>
        <dt>${award.label}</dt>
        <dd><strong>${award.names.join(" and ")}</strong><span>${award.detail}</span></dd>
      </div>`)}</dl>
    </section>`;
}

function soloFacts(recap: GroupRecap): Html {
  const member = recap.members[0].recap;
  const facts: Array<[string, string, string]> = [
    ["Biggest day", dayLabel(recap.period, member.peakDay), `${fmtTokensShort(member.peakTokens)} tokens`],
  ];
  if (member.longestRun >= MIN_RUN) facts.push(["Longest unbroken run", runLength(member), "without an idle half hour"]);
  if (member.weekendDays > 0) facts.push(["Weekends", plural(member.weekendDays, "day"), "on a Saturday or Sunday"]);
  if (member.turns > 0) facts.push(["Turns", member.turns.toLocaleString("en-US"), `${Math.round(member.turns / member.activeDays).toLocaleString("en-US")} per active day`]);
  return html`<section>
      <h2>In detail</h2>
      <dl class="awards${facts.length === 4 ? " four" : ""}">${facts.map(([label, value, detail]) => html`<div><dt>${label}</dt><dd><strong>${value}</strong><span>${detail}</span></dd></div>`)}</dl>
    </section>
    <section class="pair">
      <div><h2>Agents</h2><ol class="ranked">${[...member.agents].sort((a, b) => b.daysUsed - a.daysUsed).slice(0, 5).map((agent) => html`<li><i style="background:${colorOf(agent.source)}"></i><span>${agentLabel(agent.source)}</span><em>${plural(agent.daysUsed, "day")}</em></li>`)}</ol></div>
      ${member.models.length ? html`<div><h2>Models</h2><ol class="ranked">${member.models.map((model) => html`<li><span>${model.name}</span><em>${plural(model.days, "day")}</em></li>`)}</ol></div>` : ""}
    </section>`;
}

function memberList(recap: GroupRecap): Html {
  const row = ({ name, href, recap: member }: GroupRecap["members"][number]) => html`<li>
        <span class="who"><strong>${href ? html`<a href="${href}">${name}</a>` : name}</strong><small><i style="background:${colorOf(mainAgent(member))}"></i>${agentLabel(mainAgent(member))}${sinceLabel(recap.period, member) ? html`<span class="first">first day ${dayLabel(recap.period, member.firstDay)}</span>` : ""}</small></span>
        <span class="num">${plural(member.activeDays, "day")}</span>
        <span class="num dim">${fmtTokensShort(member.tokens)}</span>
      </li>`;
  const rest = recap.members.slice(LIST_LIMIT);
  // A disclosure for the last one or two would cost more than it hides.
  const shown = rest.length > 2 ? recap.members.slice(0, LIST_LIMIT) : recap.members;
  return html`<section>
      <h2>Everyone, by active days</h2>
      <ol class="members">${shown.map(row)}</ol>
      ${rest.length > 2 ? html`<details><summary>${rest.length} more</summary><ol class="members">${rest.map(row)}</ol></details>` : ""}
    </section>`;
}

/** A page that has nothing to show, and says why. */
export function emptyPage(heading: string, message: string, periodId: string): Html {
  return shell({
    title: `${heading}: ${periodId} on ccclub`,
    description: message,
    body: html`<header><p class="kicker">${periodId} on ccclub</p><h1>${heading}</h1><p class="lead">${message}</p></header>`,
  });
}

function shell(opts: { title: string; description: string; page?: RecapPage; body: Html }): Html {
  const { title, description, page, body } = opts;
  return html`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <meta name="description" content="${description}" />
  <meta name="robots" content="noindex" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="ccclub" />
  <meta property="og:title" content="${title}" />
  <meta property="og:description" content="${description}" />
  ${page?.url ? html`<meta property="og:url" content="${page.url}" />` : ""}
  ${page ? html`<meta property="og:image" content="${page.imageUrl}" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:image" content="${page.imageUrl}" />` : ""}
  <meta name="theme-color" content="#1a1816" />
  <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
  <style>${raw(CSS)}</style>
</head>
<body>
  <div class="wrap">
    <nav><a href="/">ccclub</a></nav>
    ${body}
  </div>
  <script>${raw(COPY_JS)}</script>
</body>
</html>`;
}

const COPY_JS = `
    (function() {
      var button = document.getElementById("copy"), text = document.getElementById("text");
      if (!button || !text) return;
      function said(word) {
        button.textContent = word;
        setTimeout(function() { button.textContent = "Copy text"; }, 1600);
      }
      // In-app browsers often refuse the clipboard; selecting leaves one tap to go.
      function select() {
        var range = document.createRange();
        range.selectNodeContents(text);
        var selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        said(document.execCommand && document.execCommand("copy") ? "Copied" : "Selected");
      }
      button.addEventListener("click", function() {
        if (!navigator.clipboard) return select();
        navigator.clipboard.writeText(text.textContent).then(function() { said("Copied"); }, select);
      });
    })();
  `;

const CSS = `
    *, *::before, *::after { margin: 0; padding: 0; box-sizing: border-box; }
    :root {
      --bg: #1a1816; --surface: #201e1c; --line: #332f2b; --line-soft: #282521;
      --text: #e8e4de; --title: #f1ede7; --muted: #979088; --brand: #d4935e; --link: #7ab7c6;
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", "PingFang SC", "Microsoft YaHei", sans-serif;
      background: var(--bg); color: var(--text); line-height: 1.6;
      -webkit-font-smoothing: antialiased; -webkit-text-size-adjust: 100%;
    }
    .wrap { max-width: 880px; margin: 0 auto; padding: 44px 24px 96px; }
    nav a { color: var(--muted); font-size: 13px; font-weight: 600; text-decoration: none; }
    nav a:hover { color: var(--link); }
    ol, ul { list-style: none; }
    a:focus-visible, button:focus-visible, summary:focus-visible { outline: 2px solid var(--link); outline-offset: 3px; border-radius: 4px; }

    header { margin: 72px 0 56px; }
    .kicker { color: var(--brand); font-size: 15px; font-weight: 600; }
    h1 {
      display: flex; align-items: center; gap: 18px; margin: 6px 0 28px;
      color: var(--title); font-size: 56px; font-weight: 700; letter-spacing: -0.035em; line-height: 1.12;
      overflow-wrap: anywhere;
    }
    .avatar { width: 60px; height: 60px; border-radius: 50%; object-fit: cover; flex: none; }
    .lead { max-width: 25em; color: var(--muted); font-size: 29px; font-weight: 500; letter-spacing: -0.018em; line-height: 1.38; text-wrap: pretty; }
    .lead b { color: var(--title); font-weight: 650; white-space: nowrap; }
    .price { margin-top: 18px; color: var(--muted); font-size: 13px; }

    section { margin-top: 72px; }
    h2 { margin-bottom: 18px; color: var(--title); font-size: 17px; font-weight: 650; letter-spacing: -0.01em; }
    code { font-family: "SF Mono", "Fira Code", Menlo, Consolas, monospace; font-size: 0.94em; color: var(--text); white-space: nowrap; }
    .note { max-width: 46em; margin-top: 6px; color: var(--muted); font-size: 13px; }

    .legend { display: flex; flex-wrap: wrap; gap: 4px 18px; margin-bottom: 14px; color: var(--muted); font-size: 13px; }
    .legend li { display: flex; align-items: center; gap: 7px; }
    .legend i { width: 10px; height: 10px; border-radius: 3px; }
    .weave { display: flex; }
    .weave-names { flex: none; width: 132px; padding-right: 14px; color: var(--muted); font-size: 13px; }
    .weave-names li { height: 24px; line-height: 17px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .weave-plot { flex: 1; min-width: 0; }
    .weave-plot svg { display: block; width: 100%; }
    .months, .mix { display: flex; }
    .months { padding: 8px 0 6px; color: var(--muted); font-size: 11px; line-height: 1.2; }
    .months span, .mix-month { flex-basis: 0; min-width: 0; }
    .mix { height: 72px; }
    .mix-month { display: flex; flex-direction: column; gap: 2px; padding-right: 2px; }
    .mix-month i { flex-basis: 0; min-height: 0; overflow: hidden; border-radius: 2px; }
    .mix-month b { display: block; padding: 2px 0 0 5px; color: #17130f; font-size: 12px; font-style: normal; font-weight: 650; line-height: 1.3; font-variant-numeric: tabular-nums; }
    .thin { opacity: 0.35; }
    .weeks { display: block; width: 100%; }
    .solo { padding-left: var(--inset); margin-top: 4px; }
    .month-rows { display: none; width: 100%; }
    .month-rows text { fill: var(--muted); font-size: 8.5px; }
    .lead-line { margin-top: 22px; color: var(--title); font-size: 19px; font-weight: 550; letter-spacing: -0.01em; line-height: 1.4; }

    .awards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 34px 28px; }
    .awards.four { grid-template-columns: repeat(2, 1fr); }
    .awards dt { color: var(--muted); font-size: 13px; }
    .awards strong { display: block; margin: 1px 0; color: var(--title); font-size: 22px; font-weight: 650; letter-spacing: -0.02em; line-height: 1.3; overflow-wrap: anywhere; }
    .awards span { color: var(--text); font-size: 14px; }

    .pair { display: grid; grid-template-columns: 1fr 1fr; gap: 28px 56px; }
    .ranked li { display: flex; align-items: center; gap: 9px; padding: 5px 0; font-size: 14px; }
    .ranked i, .who i { flex: none; width: 8px; height: 8px; border-radius: 3px; }
    .ranked span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
    .ranked em { color: var(--muted); font-style: normal; font-variant-numeric: tabular-nums; }

    .members li { display: grid; grid-template-columns: 1fr 90px 90px; align-items: baseline; gap: 12px; padding: 9px 0; border-top: 1px solid var(--line-soft); }
    .who { min-width: 0; display: flex; align-items: baseline; gap: 14px; }
    .who strong { min-width: 0; color: var(--text); font-size: 15px; font-weight: 550; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .who a { color: inherit; text-decoration: underline; text-decoration-color: var(--line); text-decoration-thickness: 1px; text-underline-offset: 4px; }
    .who a:hover { color: var(--link); }
    .who small { flex: none; display: inline-flex; align-items: center; gap: 7px; color: var(--muted); font-size: 13px; }
    .num { text-align: right; font-size: 14px; font-variant-numeric: tabular-nums; }
    .dim { color: var(--muted); }
    .first::before { content: "·"; margin-right: 7px; }
    summary { padding: 12px 0; border-top: 1px solid var(--line-soft); color: var(--link); font-size: 14px; cursor: pointer; list-style: none; }
    summary::-webkit-details-marker { display: none; }
    details[open] summary { display: none; }

    .card { display: block; width: 100%; height: auto; border: 1px solid var(--line-soft); border-radius: 14px; }
    pre { margin-top: 20px; padding: 18px 20px; border: 1px solid var(--line-soft); border-radius: 14px; background: var(--surface); color: var(--text); font: inherit; font-size: 14px; white-space: pre-wrap; overflow-wrap: anywhere; }
    .actions { display: flex; align-items: center; gap: 20px; margin-top: 16px; }
    button { padding: 9px 18px; border: 0; border-radius: 9px; background: var(--title); color: #1a1816; font: inherit; font-size: 14px; font-weight: 600; cursor: pointer; }
    .actions a { color: var(--link); font-size: 14px; text-decoration: none; }
    .actions a:hover { text-decoration: underline; }

    @media (max-width: 640px) {
      .wrap { padding: 24px 20px 64px; }
      header { margin: 44px 0 44px; }
      h1 { font-size: 38px; margin-bottom: 20px; gap: 14px; }
      .avatar { width: 46px; height: 46px; }
      .lead { font-size: 22px; }
      section { margin-top: 56px; }
      .weave:not(.named) { margin: 0 -20px; }
      .weave:not(.named) .months, .weave:not(.named) .mix { padding-left: 2px; }
      .weave-names { width: 84px; padding-right: 10px; font-size: 12px; }
      .named .months { font-size: 9px; }
      .mix-month b { padding-left: 3px; font-size: 10px; }
      .weeks { display: none; }
      .month-rows { display: block; }
      .solo { padding-left: 0; margin-top: 10px; }
      .awards, .awards.four { grid-template-columns: 1fr 1fr; gap: 26px 18px; }
      .awards strong { font-size: 18px; }
      .awards span { font-size: 13px; line-height: 1.45; display: block; }
      .pair { grid-template-columns: 1fr; }
      .members li { grid-template-columns: 1fr 66px 58px; gap: 8px; }
      .who { display: block; }
      .who strong { display: block; }
      .who small { font-size: 12px; }
    }
  `;

// ── Share images ─────────────────────────────────────────────

const W = 1200;
const H = 630;
const PAD = 64;

function ogFrame(body: string): string {
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" font-family="Inter, 'Noto Sans SC'">
  <rect width="${W}" height="${H}" fill="#1a1816"/>
  ${body}
</svg>`;
}

/** The largest size, up to `max`, at which a bold line fits `width`, and the line cut to fit below `min`. */
function fitLine(s: string, width: number, max: number, min: number): { text: string; size: number } {
  const size = Math.max(min, Math.min(max, Math.floor(width / textEms(s))));
  return { text: fitEms(s, width / size), size };
}

function ogHeader(recap: GroupRecap, title: string, width: number, x = PAD): string {
  const line = fitLine(title, width, 64, 40);
  return `<text x="${x}" y="76" font-size="24" font-weight="700" fill="#d4935e">${recap.period.id} on ccclub.dev</text>
  <text x="${x}" y="144" font-size="${line.size}" font-weight="700" letter-spacing="-1" fill="#f1ede7">${svgEsc(line.text)}</text>`;
}

function ogFigures(figures: Array<[string, string]>, y: number): string {
  const spans = figures.map(([value, label], i) =>
    `<tspan dx="${i ? 30 : 0}" font-size="34" font-weight="700" fill="#f1ede7">${svgEsc(value)}</tspan><tspan dx="9" font-size="24" fill="#979088">${svgEsc(label)}</tspan>`);
  return `<text x="${PAD}" y="${y}">${spans.join("")}</text>`;
}

function ogLegend(mix: MonthMix[], y: number): string {
  // Spaced with spaces, not dx: resvg leaves dx out of the width it anchors by.
  const spans = legendOf(mix).map((entry, i) =>
    `<tspan fill="${entry.color}">${i ? "     " : ""}●</tspan><tspan fill="#979088"> ${svgEsc(entry.label)}</tspan>`);
  return `<text x="${W - PAD}" y="${y}" font-size="19" text-anchor="end" xml:space="preserve">${spans.join("")}</text>`;
}

/** Break a short phrase onto two lines at most. */
function wrapEms(s: string, maxEms: number): string[] {
  if (textEms(s) <= maxEms) return [s];
  const words = s.split(" ");
  let first = words.shift()!;
  while (words.length > 0 && textEms(`${first} ${words[0]}`) <= maxEms) first += ` ${words.shift()}`;
  return [first, fitEms(words.join(" "), maxEms)];
}

function ogColumns(columns: Array<{ label: string; value: string; detail: string }>, y: number): string {
  const width = (W - 2 * PAD) / columns.length;
  return columns.map(({ label, value, detail }, i) => {
    const x = PAD + i * width;
    const line = fitLine(value, width - 28, 30, 24);
    return `<text x="${x}" y="${y}" font-size="19" fill="#979088">${svgEsc(label)}</text>
  <text x="${x}" y="${y + 38}" font-size="${line.size}" font-weight="700" fill="#f1ede7">${svgEsc(line.text)}</text>
  ${wrapEms(detail, (width - 24) / 18.5).map((part, row) => `<text x="${x}" y="${y + 68 + row * 25}" font-size="19" fill="#cfc8c0">${svgEsc(part)}</text>`).join("")}`;
  }).join("\n  ");
}

/** The weave from edge to edge. No amounts of money: these travel outside the group. */
export function groupOgSvg(recap: GroupRecap, title: string, text: OgText): string {
  const total = periodDays(recap.period);
  const rows = recap.members.length;
  // Two or three rows stretched to the full band would read as blocks, not days.
  const height = Math.min(192, rows * 48);
  const top = 236 + (192 - height) / 2;
  const awards = recap.awards.slice(0, 4).map((award) => ({
    label: award.label,
    value: award.names.map((name) => text.fit(name, "A member")).join(" and "),
    detail: award.detail,
  }));
  return ogFrame(`${ogHeader(recap, text.fit(title, "Our group"), W - 2 * PAD)}
  ${ogLegend(recap.mix, 76)}
  ${ogFigures([
    [String(rows), "people"],
    [recap.memberDays.toLocaleString("en-US"), "days of coding"],
    [fmtTokensShort(recap.tokens), "tokens"],
  ], 200)}
  <g transform="translate(0 ${top}) scale(${W / total} ${height / rows})">${weavePaths(recap, rows <= NAMED_ROWS ? 0.22 : 0.18)}</g>
  ${ogColumns(awards, 478)}`);
}

export function memberOgSvg(recap: GroupRecap, title: string, avatarDataUri: string | null, text: OgText): string {
  const member = recap.members[0].recap;
  const step = 20.4;
  const offset = avatarDataUri ? 124 : 0;
  const avatar = avatarDataUri
    ? `<clipPath id="av"><circle cx="${PAD + 48}" cy="104" r="48"/></clipPath><image href="${avatarDataUri}" x="${PAD}" y="56" width="96" height="96" clip-path="url(#av)" preserveAspectRatio="xMidYMid slice"/>`
    : "";
  const facts = [
    { label: "Longest streak", value: plural(member.longestStreak, "day"), detail: "" },
    { label: "Biggest day", value: `${fmtTokensShort(member.peakTokens)} tokens`, detail: dayLabel(recap.period, member.peakDay) },
    ...member.models.slice(0, 2).map((model, i) => ({
      label: i === 0 ? "Most used models" : "",
      value: model.name,
      detail: plural(model.days, "day"),
    })),
  ];
  return ogFrame(`${avatar}
  ${ogHeader(recap, text.fit(title, "A year of coding"), W - 2 * PAD - offset, PAD + offset)}
  ${ogLegend(recap.mix, 76)}
  ${ogFigures([
    [String(member.activeDays), `active days${sinceLabel(recap.period, member)}`],
    [fmtTokensShort(member.tokens), "tokens"],
  ], 212)}
  <g transform="translate(${PAD} 260)">${weekSquares(member, recap.period, recap.elapsed, 16.6, step)}</g>
  ${ogColumns(facts, 482)}`);
}

/** Every member-supplied string an image will draw, to decide which fonts it needs. */
export function ogStrings(recap: GroupRecap, title: string): string[] {
  return [title, ...recap.awards.slice(0, 4).flatMap((award) => award.names)];
}
