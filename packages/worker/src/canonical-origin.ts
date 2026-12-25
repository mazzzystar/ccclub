import type { MiddlewareHandler } from "hono";

const HOST = "ccclub.dev";

/**
 * Where a page request should have gone, or null when it is already there.
 *
 * Cloudflare answers for this hostname on plain HTTP and on its alternate
 * ports (8080, 8443, …) as well as on 443, so every page existed at several
 * addresses and a visitor could stay on an unencrypted one.
 *
 * Only pages move. Installed CLIs keep calling the exact API URL they were
 * configured with, for months, and a client that follows a 301 turns its POST
 * into a GET. Other hosts are left alone so `wrangler dev` keeps working.
 */
export function canonicalPageURL(request: Request): string | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const url = new URL(request.url);
  if (url.hostname !== HOST) return null;
  if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return null;

  // If the zone ever terminates TLS and hands the Worker an http:// URL, the
  // visitor is already on HTTPS and redirecting them would loop.
  const plain = url.protocol === "http:" && !/"scheme":\s*"https"/.test(request.headers.get("CF-Visitor") ?? "");
  if (!plain && url.port === "") return null;

  return `https://${HOST}${url.pathname}${url.search}`;
}

export const canonicalOrigin: MiddlewareHandler = async (c, next) => {
  const target = canonicalPageURL(c.req.raw);
  if (target !== null) return c.redirect(target, 301);
  await next();
};
