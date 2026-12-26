// The language somebody chose on this site, on any page that offers a choice.
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";

const LANG_COOKIE = "ccclub_lang";

export function savedLang(c: Context): string | undefined {
  return getCookie(c, LANG_COOKIE);
}

/** Kept for a year. */
export function saveLang(c: Context, lang: string): void {
  setCookie(c, LANG_COOKIE, lang, { path: "/", maxAge: 60 * 60 * 24 * 365, sameSite: "Lax" });
}
