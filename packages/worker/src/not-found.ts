import { html, raw } from "hono/html";
import type { Context } from "hono";
import type { Env } from "./types.js";
import { BLOG_CSS } from "./blog.js";

/**
 * The answer to an address that is not on this site. A browser gets a page
 * with a way on; the API keeps the plain text it has always sent, because
 * installed CLIs read it.
 */
export function notFound(c: Context<{ Bindings: Env }>): Response | Promise<Response> {
  if (c.req.path === "/api" || c.req.path.startsWith("/api/")) return c.text("404 Not Found", 404);
  return c.html(page(), 404);
}

function page() {
  return html`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex" />
  <title>Page not found | ccclub</title>
  <meta name="theme-color" content="#1a1816" />
  <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
  <style>${raw(BLOG_CSS)}</style>
</head>
<body>
  <div class="wrap">
    <article class="post">
      <h1>There is no page here.</h1>
      <p>Looking for a board? Its address is <code>ccclub.dev/g/</code> and the six-letter code your friend sent you.</p>
      <p><a href="/">Home</a> &nbsp;·&nbsp; <a href="/guides">Guides</a> &nbsp;·&nbsp; <a href="/g/global">Global board</a></p>
    </article>
  </div>
</body>
</html>`;
}
