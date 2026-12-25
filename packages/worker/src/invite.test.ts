import { describe, expect, it } from "vitest";
import type { Env } from "./types.js";
import { dashboardRoute } from "./dashboard.js";
import { inviteRoute } from "./invite.js";

const JOINED = "2026-01-01T00:00:00.000Z";

function testEnv(name: string, creator: string): Env {
  const group = {
    name,
    code: "ABCDEF",
    createdBy: "user0",
    createdAt: JOINED,
    members: [{ userId: "user0", displayName: creator, joinedAt: JOINED }],
  };
  const KV = {
    async get(key: string) {
      return key === "group:ABCDEF" ? group : null;
    },
  } as unknown as KVNamespace;
  return { KV };
}

async function invitePage(name = "Test Club", creator = "Ann"): Promise<string> {
  return (await inviteRoute.request("/invite/ABCDEF", {}, testEnv(name, creator))).text();
}

describe("names on pages that get shared", () => {
  it("are escaped once, so an apostrophe reads as one", async () => {
    const page = await invitePage("Ann's club", "Ann O'Neil");
    expect(page).toContain('<div class="group-name">Ann&#39;s club</div>');
    expect(page).toContain("<strong>Ann O&#39;Neil</strong>");
    expect(page).toContain('<div class="member-names">Ann O&#39;Neil</div>');
    expect(page).toContain('content="Ann O&#39;Neil invites you to join Ann&#39;s club"');
    expect(page).not.toContain("&amp;#39;");

    const board = await (await dashboardRoute.request("/g/ABCDEF", {}, testEnv("Ann's club", "Ann"))).text();
    expect(board).toContain("<title>Ann&#39;s club \u2014 ccclub</title>");
    expect(board).not.toContain("&amp;#39;");
  });

  it("are still escaped", async () => {
    const hostile = '"><script>alert(1)</script>';
    const env = testEnv(hostile, hostile);
    expect(await (await inviteRoute.request("/invite/ABCDEF", {}, env)).text()).not.toContain("<script>alert(1)");
    expect(await (await dashboardRoute.request("/g/ABCDEF", {}, env)).text()).not.toContain("<script>alert(1)");
  });
});
