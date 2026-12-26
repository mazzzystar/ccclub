import { describe, expect, it } from "vitest";
import { OPEN_CLUB_CODE } from "@ccclub/shared";
import { recapLink } from "../recap-link.js";

const me = { apiUrl: "https://ccclub.dev", userId: "u1" };
const DECEMBER = Date.UTC(2026, 11, 26);

describe("recapLink", () => {
  it("leads to the member's own year in the group, opened by the group's code", () => {
    expect(recapLink(me, "K7Q2ZM", true, DECEMBER)).toEqual({ label: "Your 2026:", url: "https://ccclub.dev/u/u1/2026?g=K7Q2ZM" });
    // Whether the period on show lists them says nothing about the year.
    expect(recapLink(me, "K7Q2ZM", false, DECEMBER)?.url).toBe("https://ccclub.dev/u/u1/2026?g=K7Q2ZM");
    expect(recapLink({ ...me, userId: "a b/c" }, "K7Q2ZM", true, DECEMBER)?.url).toBe("https://ccclub.dev/u/a%20b%2Fc/2026?g=K7Q2ZM");
  });

  it("leads to the open club's year, since that club's code opens nobody's own", () => {
    for (const code of [OPEN_CLUB_CODE, OPEN_CLUB_CODE.toLowerCase()]) {
      expect(recapLink(me, code, true, DECEMBER)).toEqual({ label: "2026:", url: `https://ccclub.dev/g/${OPEN_CLUB_CODE}/2026` });
    }
  });

  it("needs no code under the global board, which lists only public profiles", () => {
    expect(recapLink(me, "global", true, DECEMBER)).toEqual({ label: "Your 2026:", url: "https://ccclub.dev/u/u1/2026" });
    expect(recapLink(me, "global", false, DECEMBER)).toBeNull();
  });

  it("is shown through January 31, UTC, like the links on the site", () => {
    expect(recapLink(me, "K7Q2ZM", true, Date.UTC(2027, 0, 31, 23, 59))).not.toBeNull();
    expect(recapLink(me, "K7Q2ZM", true, Date.UTC(2027, 1, 1))).toBeNull();
    expect(recapLink(me, OPEN_CLUB_CODE, true, Date.UTC(2027, 1, 1))).toBeNull();
  });
});
