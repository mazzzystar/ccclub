import { afterEach, describe, expect, it, vi } from "vitest";
import { startSpinner } from "../spinner.js";

const saved = { isTTY: process.stderr.isTTY, columns: process.stderr.columns };

function terminal(isTTY: boolean, columns: number | undefined): void {
  Object.assign(process.stderr, { isTTY, columns });
}

afterEach(() => {
  Object.assign(process.stderr, saved);
  vi.restoreAllMocks();
});

describe("startSpinner", () => {
  it.each([
    ["no terminal", false, undefined],
    ["a terminal without a size", true, 0],
  ])("prints only the outcome with %s", (_name, isTTY, columns) => {
    terminal(isTTY, columns);
    const written: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { written.push(String(chunk)); return true; });

    const spinner = startSpinner("Working...");
    expect(spinner.isSpinning).toBe(false);
    expect(written).toEqual([]);
    spinner.succeed("Done");
    expect(written.join("")).toContain("Done");
  });
});
