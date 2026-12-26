// The recap as a page. It opens on the poster, the one thing made to be kept
// and passed on, and tells the year below it: one thing per screen, scrolled
// through like a story, back to the poster and the way into the group.
import { html, raw } from "hono/html";
import type { AgentSource } from "@ccclub/shared";
import { textEms } from "./og-cjk.js";
import { agentName } from "./recap-copy.js";
import type { Copy } from "./recap-copy.js";
import type { Lang } from "./recap-lang.js";
import type { MonthMix } from "./recap-core.js";
import { LIGHT, YEAR_COLUMNS, accentOf, headlineLines, qrSvg, yearPaths } from "./recap-poster.js";
import type { Graphic, RosterEntry, Screen, Story } from "./recap-story.js";

type Html = ReturnType<typeof html>;

export interface RecapPage {
  title: string;
  description: string;
  /** Day of the week the year starts on, 0 for Sunday. */
  firstWeekday: number;
  lang: Lang;
  /** This page's own address, relative to itself: its query, or a bare "?". */
  here: string;
  posterPath: string;
  /** The poster's dark, shown until its frost is there. */
  posterGround: string;
  /** Where the poster's frosted ground is served from: a small file that comes long before the poster. */
  posterFrost: string;
  /** The poster as markup, for the browser to draw under the picture until the picture is there. */
  posterDraft: string;
  /** The recap's one colour: its look's, the same as on its images. */
  accent: string;
  /** Why the poster has the colour it has, or "" when nothing decided it. */
  lookWhy: string;
  previewUrl: string;
  /** What the QR code opens: a group's invite, or ccclub itself when no group may be named. */
  qrUrl: string;
  /** The group the code joins, or "" . */
  joins: string;
  /**
   * The address to pass on. Absent on a private member's recap, whose only
   * working address holds their group's invite code.
   */
  shareUrl?: string;
  /** Whose page it is, to say why there is no link to copy. */
  owner: string;
}

// ── Graphics ─────────────────────────────────────────────────

function yearGraphic(fill: string, firstWeekday: number, copy: Copy): Html {
  const paths = [...yearPaths(fill, firstWeekday, 0.8)]
    .map(([step, d]) => `<path class="${step === "0" ? "idle" : step === "1" ? "on" : "lit"}"${LIGHT[step] < 1 ? ` opacity="${LIGHT[step]}"` : ""} d="${d}"/>`)
    .join("");
  return html`${raw(`<svg viewBox="0 0 ${YEAR_COLUMNS - 0.2} 6.8" aria-hidden="true">${paths}</svg>`)}
      <p class="scale">${Array.from({ length: 12 }, (_, month) => html`<span>${copy.month(month)}</span>`)}</p>`;
}

function hoursGraphic(days: number[], at: number, note: string): Html {
  const top = Math.max(...days);
  const bars = days.map((n, hour) => {
    const height = Math.max(0.12, (n / top) * 6.8);
    return `<path class="${hour === at ? "lit" : "on"}" d="M${hour * 2.2} ${(6.8 - height).toFixed(2)}h1.8V6.8h-1.8z"/>`;
  }).join("");
  return html`${raw(`<svg viewBox="0 0 52.4 6.8" aria-hidden="true">${bars}</svg>`)}
      <p class="scale hours">${[0, 6, 12, 18].map((hour) => html`<span>${hour}:00</span>`)}</p>
      <p class="aside">${note}</p>`;
}

/** Bars of the few agents that have a colour of their own, and grey for the rest. */
function campColor(source: AgentSource): string {
  return source === "claude" || source === "codex" || source === "opencode" ? accentOf(source) : "#8f8880";
}

function monthsGraphic(mix: MonthMix[], note: string, copy: Copy): Html {
  const top = Math.max(1, ...mix.map((month) => month.total));
  const order: AgentSource[] = [...new Set(mix.flatMap((month) => month.shares.map((share) => share.source)))].sort();
  const bars = mix.map((month, i) => {
    let y = 6.8;
    return order.map((source) => {
      const days = month.shares.find((share) => share.source === source)?.days ?? 0;
      if (!days) return "";
      const height = (days / top) * 6.8;
      y -= height;
      return `<path fill="${campColor(source)}" d="M${(i * 4.4).toFixed(1)} ${y.toFixed(2)}h4v${height.toFixed(2)}h-4z"/>`;
    }).join("");
  }).join("");
  return html`${raw(`<svg viewBox="0 0 52.4 6.8" aria-hidden="true">${bars}</svg>`)}
      <p class="scale">${mix.map(({ month }) => html`<span>${copy.month(month)}</span>`)}</p>
      <p class="aside">${note}</p>`;
}

function graphic(g: Graphic, page: RecapPage, copy: Copy): Html {
  const body = g.kind === "year" ? yearGraphic(g.fill, page.firstWeekday, copy)
    : g.kind === "hours" ? hoursGraphic(g.days, g.at, g.note)
    : monthsGraphic(g.mix, g.note, copy);
  return html`<div class="graphic">${body}</div>`;
}

// ── Screens ──────────────────────────────────────────────────

/** How wide the hero sets, in ems of its own size. The unit after it is set at a third. */
function heroEms(screen: Screen): number {
  const unit = screen.unit ? textEms(screen.unit) * 0.3 + 0.12 : 0;
  return Math.max(...screen.hero.map((text) => textEms(text))) + unit;
}

/**
 * A long name in two halves that stay on one line where there is room and part
 * evenly where there is not. `text-wrap: balance` alone would do, but in-app
 * browsers often lack it and would leave a last character on its own.
 */
function heroText(text: string): Html | string {
  const natural = headlineLines(text);
  const [first, second] = natural.length > 1 ? natural : headlineLines(text, true);
  if (!second) return text;
  const gap = text.slice(text.indexOf(first) + first.length, text.lastIndexOf(second));
  return html`<b>${first}</b>${gap}<b>${second}</b>`;
}

/** Keeps `gpt-5.6-sol` and its like from being cut at a hyphen when a line ends there. */
function unbroken(sentence: string): Array<Html | string> {
  return sentence.split(/(\w[\w.]*(?:-[\w.]*\w)+)/).map((part, i) => (i % 2 && part.length <= 24 ? html`<span class="id">${part}</span>` : part));
}

/**
 * Both languages, the one in use marked. A form and not two links: it changes
 * what the site remembers, which only the reader's own press may do and an
 * address somebody passes on may not. `at` is the screen to come back to.
 */
function langSwitch({ lang, here }: Pick<RecapPage, "lang" | "here">, at: "top" | "scan"): Html {
  const button = (value: Lang, tag: string, label: string) =>
    html`<button name="lang" value="${value}" lang="${tag}"${value === lang ? raw(' aria-current="true"') : ""}>${label}</button>`;
  return html`<form class="langs" method="post" action="${here}" aria-label="语言 / Language"><input type="hidden" name="at" value="${at}" />${button("zh", "zh-CN", "中文")}<i aria-hidden="true">·</i>${button("en", "en", "EN")}</form>`;
}

function screenSection(screen: Screen, page: RecapPage, copy: Copy): Html {
  const hero = html`${screen.hero.map((text, i) => html`${i ? html`<br />` : ""}<span${screen.counts ? raw(" data-count") : ""}>${heroText(text)}</span>`)}${screen.unit ? html`<small>${screen.unit}</small>` : ""}`;
  return html`<section id="${screen.id}">
      <div class="say">
        <h2>${screen.label}</h2>
        <p class="hero" style="--ems:${heroEms(screen).toFixed(2)}">${hero}</p>
        ${screen.sentence ? html`<p class="line">${unbroken(screen.sentence)}</p>` : ""}
      </div>
      ${screen.graphic ? graphic(screen.graphic, page, copy) : ""}
    </section>`;
}

/** Names that fit a phone's screen. A longer list has to be scrolled through. */
const ROSTER_FITS = 10;

function rosterSection(roster: { label: string; entries: RosterEntry[] }): Html {
  return html`<section id="everyone" class="tall">
      <h2>${roster.label}</h2>
      <ol>${roster.entries.map(({ name, href, title }) => html`<li>${href ? html`<a href="${href}">${name}</a>` : html`<span>${name}</span>`}<em>${title}</em></li>`)}</ol>
    </section>`;
}

/**
 * The poster as large as the screen allows, on its own frosted ground. The
 * picture takes a second or more to be drawn and sent, so where the page
 * opens on it the browser draws the same poster under it at once, and the
 * picture comes in over that. It stays an `img`: a long press on it is how a
 * picture is saved inside a chat app.
 */
function card(page: RecapPage, first: boolean): Html {
  return html`<figure class="card" style="background-color:${page.posterGround};background-image:url(${page.posterFrost})">
        ${first ? html`<div aria-hidden="true">${raw(page.posterDraft)}</div>` : ""}
        <img src="${page.posterPath}" width="1080" height="1440" alt="${page.title}"${raw(first ? ' fetchpriority="high"' : ' loading="lazy"')} onload="this.className='in'" />
      </figure>`;
}

function actions(page: RecapPage, copy: Copy): Html {
  return html`<div class="actions"><a class="save" href="${page.posterPath}" download="ccclub-2026.png">${copy.end.save}</a>${page.shareUrl ? html`<button type="button" class="copy" data-url="${page.shareUrl}" data-done="${copy.end.copied}">${copy.end.copy}</button>` : ""}</div>`;
}

/** What the page opens on. `next` is the screen below it. */
function posterSection(page: RecapPage, copy: Copy, next: string): Html {
  return html`<section id="poster">
      <nav><a href="/">ccclub</a>${langSwitch(page, "top")}</nav>
      <h1 class="unseen">${page.title}</h1>
      ${card(page, true)}
      ${actions(page, copy)}
      <p class="more"><span class="hold">${copy.end.hold} · </span><a href="#${next}">${copy.end.more} <i aria-hidden="true">↓</i></a></p>
    </section>`;
}

/** The poster again where the story ends, for whoever read all of it first. */
function endSection(page: RecapPage, copy: Copy): Html {
  // What stands under the poster here, so that it is as tall as the rest leaves room for.
  const room = 124 + (page.lookWhy ? 60 : 0);
  return html`<section id="end" style="--room:${room}px">
      ${card(page, false)}
      ${actions(page, copy)}
      ${page.lookWhy ? html`<p class="why">${page.lookWhy.split(/(?<=[：:]) */).map((part) => html`<span>${part}</span>${part.endsWith(":") ? " " : ""}`)}</p>` : ""}
    </section>`;
}

function qrSection(page: RecapPage, copy: Copy): Html {
  const name = page.joins || "ccclub.dev";
  const [before, after] = copy.end.privateNote(page.owner);
  return html`<section id="scan">
      <div class="say">
        <h2>${page.joins ? copy.end.scanJoin : copy.end.scanSite}</h2>
        <p class="hero" style="--ems:${textEms(name).toFixed(2)}">${heroText(name)}</p>
        <a class="qr" href="${page.qrUrl}">${raw(`<svg viewBox="0 0 100 100" role="img" aria-label="QR">${qrSvg(page.qrUrl, 0, 0, 100)}</svg>`)}</a>
        <p class="line">${page.joins ? copy.end.scanJoinBody : copy.end.scanSiteBody}</p>
      </div>
      <footer>
        ${page.shareUrl ? "" : html`<p class="aside">${before}<code>ccclub profile --public</code>${after}</p>`}
        <a href="/">ccclub.dev</a>${langSwitch(page, "scan")}
      </footer>
    </section>`;
}

export function recapPage(story: Story, page: RecapPage, copy: Copy): Html {
  // The story's cover says what the poster says, and the poster is what the page opens on.
  const screens = story.screens.filter((screen) => screen.id !== "cover");
  return shell({
    title: page.title,
    description: page.description,
    copy,
    accent: page.accent,
    long: (story.roster?.entries.length ?? 0) > ROSTER_FITS,
    head: html`${page.shareUrl ? html`<meta property="og:url" content="${page.shareUrl}" />` : ""}
  <meta property="og:image" content="${page.previewUrl}" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:image" content="${page.previewUrl}" />
  <noscript><style>.card img { opacity: 1; }</style></noscript>`,
    body: html`${posterSection(page, copy, screens[0]?.id ?? (story.roster ? "everyone" : "end"))}
    ${screens.map((screen) => screenSection(screen, page, copy))}
    ${story.roster ? rosterSection(story.roster) : ""}
    ${endSection(page, copy)}
    ${qrSection(page, copy)}
    <script>${raw(PAGE_JS)}</script>`,
  });
}

/** A page that has nothing to show, and says why. */
export function emptyPage(heading: string, message: string, page: Pick<RecapPage, "lang" | "here">, copy: Copy): Html {
  return shell({
    title: `${heading} · 2026`,
    description: message,
    copy,
    accent: accentOf("claude"),
    body: html`<section id="cover">
      <nav><a href="/">ccclub</a>${langSwitch(page, "top")}</nav>
      <div class="say"><h1 class="hero" style="--ems:${textEms(heading).toFixed(2)}">${heroText(heading)}</h1><p class="line">${message.split(/(ccclub profile --public)/).map((part, i) => (i % 2 ? html`<code>${part}</code>` : part))}</p></div>
    </section>`,
  });
}

function shell(opts: { title: string; description: string; copy: Copy; accent: string; long?: boolean; head?: Html; body: Html }): Html {
  return html`<!DOCTYPE html>
<html lang="${opts.copy.tag}"${opts.long ? raw(' class="long"') : ""} style="--accent:${opts.accent}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>${opts.title}</title>
  <meta name="description" content="${opts.description}" />
  <meta name="robots" content="noindex" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="ccclub" />
  <meta property="og:title" content="${opts.title}" />
  <meta property="og:description" content="${opts.description}" />
  ${opts.head ?? ""}
  <meta name="theme-color" content="#1a1816" />
  <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
  <style>${raw(CSS)}</style>
</head>
<body>
  <main>
    ${opts.body}
  </main>
</body>
</html>`;
}

// Figures count up once, the first time their screen is on view. They start
// from the smallest number with as many digits, so nothing around them moves.
const PAGE_JS = `
    (function() {
      document.querySelectorAll(".copy").forEach(function(button) {
        var label = button.textContent;
        button.addEventListener("click", function() {
          var url = button.getAttribute("data-url");
          function done() {
            button.textContent = button.getAttribute("data-done");
            setTimeout(function() { button.textContent = label; }, 1600);
          }
          // In-app browsers often refuse the clipboard; the old way needs a field to select.
          function byHand() {
            var field = document.createElement("textarea");
            field.value = url;
            field.style.cssText = "position:fixed;top:0;opacity:0";
            document.body.appendChild(field);
            field.select();
            if (document.execCommand("copy")) done();
            field.remove();
          }
          if (navigator.clipboard) navigator.clipboard.writeText(url).then(done, byHand);
          else byHand();
        });
      });

      // On an iPhone a link that saves puts the picture among documents. The
      // share sheet puts it among photos, and can hand it to a chat. It has to
      // open within the tap, so the file is made ready as soon as the picture is.
      var picture = document.querySelector(".card img");
      var apple = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
      if (picture && apple && navigator.share && navigator.canShare && window.File) {
        var file = null;
        var ready = function() {
          try {
            var canvas = document.createElement("canvas");
            canvas.width = picture.naturalWidth;
            canvas.height = picture.naturalHeight;
            canvas.getContext("2d").drawImage(picture, 0, 0);
            canvas.toBlob(function(blob) {
              if (!blob) return;
              var made = new File([blob], "ccclub-2026.png", { type: "image/png" });
              if (navigator.canShare({ files: [made] })) file = made;
            }, "image/png");
          } catch (e) {}
        };
        if (picture.complete && picture.naturalWidth) setTimeout(ready, 400);
        else picture.addEventListener("load", function() { setTimeout(ready, 400); });
        document.querySelectorAll(".save").forEach(function(link) {
          link.addEventListener("click", function(event) {
            if (!file) return;
            event.preventDefault();
            // Whatever goes wrong, short of the reader closing the sheet, the link still does what it did.
            navigator.share({ files: [file] }).catch(function(error) {
              if (!error || error.name !== "AbortError") location.href = link.href;
            });
          });
        });
      }

      if (!window.IntersectionObserver || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      var seen = new IntersectionObserver(function(entries) {
        entries.forEach(function(entry) {
          if (!entry.isIntersecting) return;
          seen.unobserve(entry.target);
          run(entry.target);
        });
      }, { threshold: 0.6 });
      function run(el) {
        var start = null;
        requestAnimationFrame(function step(now) {
          if (start === null) start = now;
          var t = Math.min(1, (now - start) / 900);
          if (t === 1) { el.textContent = el.final; return; }
          el.textContent = el.at(1 - Math.pow(1 - t, 3));
          requestAnimationFrame(step);
        });
      }
      document.querySelectorAll("[data-count]").forEach(function(el) {
        var parts = el.textContent.match(/^([0-9]+)(\\.[0-9]+)?(.*)$/);
        if (!parts || parts[1].length < 2) return;
        var to = parseFloat(parts[1] + (parts[2] || ""));
        var from = Math.pow(10, parts[1].length - 1);
        var decimals = parts[2] ? parts[2].length - 1 : 0;
        el.final = el.textContent;
        el.at = function(t) { return (from + (to - from) * t).toFixed(decimals) + parts[3]; };
        el.textContent = el.at(0);
        seen.observe(el);
      });
    })();
  `;

const CSS = `
    *, *::before, *::after { margin: 0; padding: 0; box-sizing: border-box; }
    :root {
      --ground: #1a1816; --text: #f1ede7; --soft: #c9c2ba; --muted: #979088;
      --idle: #25221f; --on: #453f3a;
      --w: min(100vw - 48px, 600px); --max: 176px; --vh: 100vh;
      --face: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", "PingFang SC", "HarmonyOS Sans SC", "MiSans", "Microsoft YaHei", sans-serif;
    }
    @supports (height: 100svh) { :root { --vh: 100svh; } }
    html { background: var(--ground); scroll-snap-type: y mandatory; -webkit-text-size-adjust: 100%; }
    /* A list taller than the screen: pages still settle when a swipe ends near one, but nothing is pulled out of the list. */
    .long { scroll-snap-type: y proximity; }
    body {
      color: var(--text); line-height: 1.5; -webkit-font-smoothing: antialiased;
      font-family: var(--face);
    }
    /* In English copy a Chinese name is one word, not a place to break the line. */
    :lang(en) :is(.line, .aside) { word-break: keep-all; }
    a { color: inherit; text-decoration: none; }
    button { border: 0; background: none; color: var(--text); font: inherit; cursor: pointer; }
    a:focus-visible, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; border-radius: 4px; }

    section {
      position: relative; display: grid; grid-template-rows: 1fr auto; width: var(--w); margin: 0 auto;
      min-height: 100vh; min-height: 100svh; padding: 72px 0 max(56px, 9vh);
      scroll-snap-align: start; scroll-snap-stop: always;
    }
    nav { position: absolute; top: 20px; left: 0; right: 0; display: flex; align-items: center; justify-content: space-between; color: var(--muted); font-size: 14px; }
    nav a { padding: 6px 0; }
    nav a:hover { color: var(--text); }
    .unseen { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
    .langs { display: flex; align-items: center; margin-right: -12px; color: var(--muted); font-size: 15px; font-weight: 500; }
    .langs i { font-style: normal; }
    .langs button { min-width: 44px; min-height: 44px; padding: 0 12px; color: inherit; }
    .langs button:hover { color: var(--text); }
    .langs [aria-current] { color: var(--text); font-weight: 700; text-decoration: underline 2px var(--accent); text-underline-offset: 6px; }

    /* Labels line up from screen to screen too; short windows give up the air above them first. */
    .say { align-self: start; min-width: 0; padding-top: max(0px, (100vh - 560px) * 0.5); padding-top: max(0px, (100svh - 560px) * 0.5); }
    h2 { color: var(--muted); font-size: 17px; font-weight: 500; }
    .hero {
      margin: 10px 0 22px -0.03em; font-weight: 700; letter-spacing: -0.045em; line-height: 1.06;
      font-size: max(38px, min(var(--w) * 0.95 / var(--ems), var(--max)));
      font-variant-numeric: tabular-nums; overflow-wrap: anywhere; text-wrap: balance;
    }
    .hero b { display: inline-block; max-width: 100%; font-weight: inherit; }
    .hero small { margin-left: 0.4em; font-size: 0.3em; font-weight: 600; letter-spacing: 0; }
    #title .hero { color: var(--accent); }
    .line { max-width: 17em; color: var(--soft); font-size: 21px; line-height: 1.5; text-wrap: pretty; overflow-wrap: anywhere; }

    .id { white-space: nowrap; }

    /* The same place and height on every screen, so only the light changes. */
    .graphic { height: calc(var(--w) * 0.13 + 46px); }
    .graphic svg { display: block; width: 100%; }
    .idle { fill: var(--idle); }
    .on { fill: var(--on); }
    .lit { fill: var(--accent); }
    .scale { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; margin-top: 7px; color: #6d6660; font-size: 10px; line-height: 14px; }
    .aside { color: var(--muted); font-size: 13px; line-height: 1.6; }
    .graphic .aside { margin-top: 3px; font-size: 11px; line-height: 16px; }

    .tall { display: block; padding-top: 88px; }
    .tall ol { margin-top: 20px; list-style: none; }
    .tall li { display: flex; align-items: baseline; justify-content: space-between; gap: 20px; }
    .tall li > :first-child { min-width: 0; padding: 7px 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 19px; font-weight: 600; letter-spacing: -0.01em; }
    .tall a:hover { color: var(--accent); }
    .tall em { flex: none; color: var(--muted); font-size: 15px; font-style: normal; }

    /*
     * The poster's two screens. The poster is as wide as a phone and as tall as
     * what stands with it leaves room for: --room is that, in all.
     */
    #poster, #end {
      --room: 168px; --pw: max(200px, min(100vw - 24px, 600px, (var(--vh) - var(--room)) * 0.75));
      display: flex; flex-direction: column; align-items: center; justify-content: center; width: 100%;
    }
    #poster { padding: 56px 0 max(16px, env(safe-area-inset-bottom)); }
    #poster nav { top: 6px; left: 50%; right: auto; width: max(var(--pw), var(--w)); transform: translateX(-50%); }
    #end { padding: 28px 0; }
    .card {
      position: relative; flex: none; width: var(--pw); aspect-ratio: 3 / 4; overflow: hidden;
      border-radius: calc(var(--pw) * 0.02); background: center / cover no-repeat;
      box-shadow: 0 0 0 1px rgb(241 237 231 / 0.07);
    }
    .card div, .card svg, .card img { position: absolute; top: 0; left: 0; display: block; width: 100%; height: 100%; }
    /* The drawing names the faces its picture is made with. A browser has its own. */
    .card svg, .card text { font-family: var(--face); }
    .card img { opacity: 0; transition: opacity 0.4s ease; }
    .card img.in { opacity: 1; }
    .actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 10px; margin-top: 14px; font-size: 16px; font-weight: 600; }
    .actions > * { display: inline-flex; align-items: center; height: 48px; padding: 0 26px; border-radius: 24px; white-space: nowrap; }
    .save { background: var(--text); color: var(--ground); }
    .copy { box-shadow: inset 0 0 0 1px rgb(241 237 231 / 0.24); }
    .more { margin-top: 10px; color: var(--muted); font-size: 13px; line-height: 20px; }
    .more a:hover { color: var(--text); }
    .more i { font-style: normal; }
    /* Only a finger can hold a picture down. */
    .hold { display: none; }
    @media (hover: none) { .hold { display: inline; } }
    .why { max-width: 24em; margin-top: 14px; padding: 0 24px; color: var(--soft); font-size: 15px; line-height: 1.5; text-align: center; text-wrap: balance; }
    /* Two lines part at the colon. */
    .why span { display: inline-block; }
    code { font-family: "SF Mono", "Fira Code", Menlo, Consolas, monospace; font-size: 0.92em; color: var(--soft); white-space: nowrap; }

    footer { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; margin-top: 18px; color: var(--muted); font-size: 14px; }
    footer .aside { flex: 0 0 100%; margin-bottom: 8px; text-wrap: pretty; }
    footer a:hover { color: var(--text); }
    #scan .hero { --max: 72px; margin-bottom: 28px; }
    .qr { display: block; width: min(58vw, 38vh, 280px); margin-bottom: 26px; }
    .qr svg { display: block; width: 100%; }

    @media (min-width: 700px) {
      :root { --max: 224px; }
      h2 { font-size: 20px; }
      .line { font-size: 26px; }
      .scale { font-size: 12px; }
      .graphic .aside { font-size: 13px; }
    }
    @media (max-height: 560px) {
      html, .long { scroll-snap-type: none; }
      :root { --max: 112px; }
    }
  `;
