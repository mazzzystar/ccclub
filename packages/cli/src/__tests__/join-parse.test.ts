import { describe, it, expect } from "vitest";
import { parseInviteCode } from "../commands/join.js";

describe("parseInviteCode", () => {
  it("accepts bare codes in any case", () => {
    expect(parseInviteCode("ABC123")).toBe("ABC123");
    expect(parseInviteCode("abc123")).toBe("ABC123");
    expect(parseInviteCode("  abc123  ")).toBe("ABC123");
  });

  it("extracts the code from pasted invite and dashboard URLs", () => {
    expect(parseInviteCode("https://ccclub.dev/invite/ABC123")).toBe("ABC123");
    expect(parseInviteCode("ccclub.dev/invite/abc123")).toBe("ABC123");
    expect(parseInviteCode("https://ccclub.dev/g/ABC123")).toBe("ABC123");
    expect(parseInviteCode("https://ccclub.dev/invite/ABC123?utm_source=x")).toBe("ABC123");
  });

  it("rejects input with nothing code-like", () => {
    expect(parseInviteCode("")).toBeNull();
    expect(parseInviteCode("https://ccclub.dev/")).toBeNull();
    expect(parseInviteCode("hello world")).toBeNull();
    expect(parseInviteCode("a".repeat(40))).toBeNull();
  });
});
