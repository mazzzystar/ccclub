import { stat } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { clientHeader } from "./client-header.js";
import { getConfigPath } from "./config.js";
import type { CliConfig } from "./config.js";

/**
 * How long after the config was last written a "never heard of it" is not
 * believed. The server's store is eventually consistent: a token it has just
 * saved can read as missing for about a minute, and a cached miss in front of
 * another can stretch that to two. Five leaves room on top, and costs nothing:
 * a server does not forget a machine within minutes of setting it up. The
 * file's age stands in for the token's, and can only make it look younger.
 */
export const NEW_IDENTITY_MS = 5 * 60 * 1000;

/** Between the two readings that have to agree, so one bad answer is not enough. */
const RECHECK_MS = 3_000;

/**
 * The server's own answer for a token it does not have. A 401 with any other
 * body comes from something in between, such as a proxy.
 */
export function isUnknownTokenAnswer(status: number, body: unknown): boolean {
  return status === 401 && (body as { error?: unknown } | null)?.error === "invalid token";
}

async function isTokenUnknown(config: CliConfig): Promise<boolean> {
  try {
    const res = await fetch(`${config.apiUrl}/api/profile`, {
      headers: { Authorization: `Bearer ${config.token}`, ...clientHeader() },
      signal: AbortSignal.timeout(8_000),
    });
    return isUnknownTokenAnswer(res.status, await res.json().catch(() => null));
  } catch {
    return false; // offline or an outage says nothing about the identity
  }
}

/**
 * Whether the server has forgotten this machine's identity. Replacing one
 * costs the user their groups, so every doubt counts for keeping it.
 * "too-new" means it said so, about an identity it may not have caught up with.
 */
export async function checkIdentity(config: CliConfig): Promise<"keep" | "too-new" | "forgotten"> {
  if (!(await isTokenUnknown(config))) return "keep";
  const written = await stat(getConfigPath()).then((info) => info.mtimeMs, () => Date.now());
  const age = Date.now() - written;
  if (age >= 0 && age < NEW_IDENTITY_MS) return "too-new";
  await sleep(RECHECK_MS);
  return await isTokenUnknown(config) ? "forgotten" : "keep";
}
