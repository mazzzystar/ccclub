import ora from "ora";
import type { Ora } from "ora";

/**
 * A spinner, or without a terminal just its outcome: starting one there would
 * print the text as a stray "- Working..." line, which only tells a script or
 * an agent that something it cannot watch has begun.
 *
 * A terminal nobody gave a size (some agents and CI systems open one) says it
 * is 0 columns wide. ora divides by that to learn how many lines to clear, and
 * then clears lines forever.
 */
export function startSpinner(text: string): Ora {
  const isEnabled = Boolean(process.stderr.isTTY) && process.stderr.columns > 0;
  const spinner = ora({ text, isEnabled });
  return isEnabled ? spinner.start() : spinner;
}
