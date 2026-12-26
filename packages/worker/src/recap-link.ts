import type { Context } from "hono";
import { html } from "hono/html";
import { LANG_VARY, langFor } from "./recap-lang.js";

/**
 * The quiet line that leads from another page to a 2026 recap, through
 * January 31, UTC; "" after that. The recaps themselves stay where they are.
 * It speaks the language the recap will, whatever the page around it does.
 *
 * `person` is whose recap it is, or null for the group's own. `group` is the
 * name of the group it is seen through, when there is one.
 */
export function recapLink(c: Context, href: string, person: string | null, group: string | null) {
  if (Date.now() >= Date.UTC(2027, 1, 1)) return "";
  c.header("Vary", LANG_VARY);
  const zh = langFor(c, person ?? "", group ?? "") === "zh";
  return zh
    ? html`<p class="recap-link" lang="zh-CN"><a href="${href}">${person === null ? "这个群" : `${person} `}的 2026 →</a></p>`
    : html`<p class="recap-link"><a href="${href}">${person === null ? "This group" : person}'s 2026 →</a></p>`;
}
