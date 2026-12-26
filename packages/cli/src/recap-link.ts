import { OPEN_CLUB_CODE } from "@ccclub/shared";
import type { CliConfig } from "./config.js";

/** The site leads people to their 2026 recaps through January 31, UTC. So does the CLI. The recaps stay. */
const SHOWN_UNTIL = Date.UTC(2027, 1, 1);

/**
 * The line under a board that leads to the year's recap, or null once the
 * season is over.
 *
 * Under a group's board it is this member's own year in that group: the
 * group's code opens it whether or not their profile is public. The open
 * club's code is published and opens nobody, and the CLI does not know who is
 * public, so under that board the line leads to the club's recap, which
 * always opens. The global board lists only public profiles: whoever is
 * `listed` there has a recap that opens without a code.
 */
export function recapLink(
  config: Pick<CliConfig, "apiUrl" | "userId">,
  code: string,
  listed: boolean,
  now = Date.now(),
): { label: string; url: string } | null {
  if (now >= SHOWN_UNTIL) return null;
  const own = `${config.apiUrl}/u/${encodeURIComponent(config.userId)}/2026`;
  if (code === "global") return listed ? { label: "Your 2026:", url: own } : null;
  if (code.toUpperCase() === OPEN_CLUB_CODE) return { label: "2026:", url: `${config.apiUrl}/g/${OPEN_CLUB_CODE}/2026` };
  return { label: "Your 2026:", url: `${own}?g=${encodeURIComponent(code)}` };
}
