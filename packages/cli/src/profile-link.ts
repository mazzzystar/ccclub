import { OPEN_CLUB_CODE } from "@ccclub/shared";
import type { CliConfig } from "./config.js";

/**
 * The address of this member's activity page.
 *
 * A profile is private unless its owner made it public, and a private one
 * opens only with the invite code of a group the owner is in. The CLI does not
 * know which of the two this profile is, so the address carries a code
 * whenever there is one that works: it then opens either way. The open club's
 * code is published and opens nothing, so it is never the one used.
 *
 * `carriesCode` tells the caller to say so: passing the address on also hands
 * over the invitation to that group.
 */
export function profileLink(
  config: Pick<CliConfig, "apiUrl" | "userId" | "groups">,
): { url: string; carriesCode: boolean } {
  const page = `${config.apiUrl}/u/${encodeURIComponent(config.userId)}`;
  const code = (config.groups ?? []).find((c) => typeof c === "string" && c.toUpperCase() !== OPEN_CLUB_CODE);
  return code
    ? { url: `${page}?g=${encodeURIComponent(code)}`, carriesCode: true }
    : { url: page, carriesCode: false };
}
