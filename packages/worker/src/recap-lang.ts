// Which of its two languages a recap, or a link to one, is in.
import type { Context } from "hono";
import { savedLang } from "./lang-cookie.js";

export type Lang = "zh" | "en";

/** What a response in the language of `langFor` depends on besides its address. */
export const LANG_VARY = "Accept-Language, Cookie";

export function isLang(value: unknown): value is Lang {
  return value === "zh" || value === "en";
}

/** The language named in the address, if it is one of the two. */
export function askedLang(c: Context): Lang | undefined {
  const asked = c.req.query("lang");
  return isLang(asked) ? asked : undefined;
}

/** Whether an `Accept-Language` lists Chinese at all, however far down. */
function readsChinese(header: string | undefined): boolean {
  return (header ?? "").toLowerCase().split(",").some((part) => /^\s*zh\b/.test(part) && !/;\s*q=0(\.0*)?\s*$/.test(part));
}

/**
 * The language to answer in: the one the address names, else the one chosen
 * on this site before. Without either it is a guess: Chinese for whoever's
 * browser lists it, because a phone set to English often belongs to someone
 * who would rather read Chinese; then by `names`, the group's or the person's,
 * which is all a link-preview crawler leaves to go by.
 *
 * Answer without `names` when the request may not see them: the language
 * would give away what a refusal has to hide.
 */
export function langFor(c: Context, ...names: string[]): Lang {
  const asked = askedLang(c);
  if (asked) return asked;
  const saved = savedLang(c);
  if (isLang(saved)) return saved;
  if (readsChinese(c.req.header("Accept-Language"))) return "zh";
  return names.some((name) => /\p{Script=Han}/u.test(name)) ? "zh" : "en";
}
