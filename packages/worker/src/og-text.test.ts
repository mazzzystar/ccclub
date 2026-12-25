import { describe, expect, it } from "vitest";
import { cleanName, safeHttpsUrl, scriptJson } from "./og-text.js";

describe("scriptJson", () => {
  it("round-trips while keeping the script element closed", () => {
    const value = { name: "</script><!-- & \u2028 -->", n: 1 };
    const text = scriptJson(value);
    expect(text).not.toMatch(/[<>&\u2028\u2029]/);
    expect(JSON.parse(text)).toEqual(value);
  });
});

describe("safeHttpsUrl", () => {
  it("keeps a plain https address as written", () => {
    expect(safeHttpsUrl(" https://example.com/a.png?x=1 ")).toBe("https://example.com/a.png?x=1");
    expect(safeHttpsUrl("https://example.com")).toBe("https://example.com");
  });

  it("refuses everything else", () => {
    for (const value of [
      "", "http://example.com/a.png", "javascript:alert(1)", "data:image/png;base64,AAAA", "//example.com/a.png",
      'https://example.com/a.png"onerror="x', "https://example.com/a b", "https://example.com/<x>", "https://",
      "https://example.com/" + "a".repeat(500), 42, null, undefined, { length: 5 },
    ]) {
      expect(safeHttpsUrl(value), String(value).slice(0, 40)).toBe("");
    }
  });
});

describe("cleanName", () => {
  it("trims and neutralises control characters", () => {
    expect(cleanName("  Ann  ", 50)).toBe("Ann");
    expect(cleanName("a\u001b[2Jb\u0000c", 50)).toBe("a [2Jb c");
    expect(cleanName("\u738b\u5c0f\u660e", 50)).toBe("\u738b\u5c0f\u660e");
  });

  it("is null for anything that is not a usable name", () => {
    expect(cleanName("   ", 50)).toBeNull();
    expect(cleanName("\n\t", 50)).toBeNull();
    expect(cleanName("x".repeat(51), 50)).toBeNull();
    expect(cleanName(["Ann"], 50)).toBeNull();
    expect(cleanName(undefined, 50)).toBeNull();
  });
});
