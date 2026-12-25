import { describe, expect, it } from "vitest";
import { OPEN_CLUB_CODE } from "@ccclub/shared";
import { profileLink } from "../profile-link.js";

const base = { apiUrl: "https://ccclub.dev", userId: "u1" };

describe("profileLink", () => {
  it("carries the code of a group, so a private profile opens", () => {
    expect(profileLink({ ...base, groups: ["K7Q2ZM"] })).toEqual({
      url: "https://ccclub.dev/u/u1?g=K7Q2ZM",
      carriesCode: true,
    });
  });

  it("never uses the open club's code, which opens no profile", () => {
    expect(profileLink({ ...base, groups: [OPEN_CLUB_CODE, "K7Q2ZM"] }).url).toBe("https://ccclub.dev/u/u1?g=K7Q2ZM");
    expect(profileLink({ ...base, groups: [OPEN_CLUB_CODE.toLowerCase()] })).toEqual({
      url: "https://ccclub.dev/u/u1",
      carriesCode: false,
    });
  });

  it("is the bare address for someone in no group", () => {
    expect(profileLink({ ...base, groups: [] })).toEqual({ url: "https://ccclub.dev/u/u1", carriesCode: false });
  });
});
