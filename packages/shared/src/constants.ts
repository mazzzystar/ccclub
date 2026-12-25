// 30-minute block window in milliseconds
export const BLOCK_DURATION_MIN = 30;
export const BLOCK_DURATION_MS = BLOCK_DURATION_MIN * 60 * 1000;

// Worker URL (override with CCCLUB_API_URL env var)
export const DEFAULT_API_URL = "https://ccclub.dev";

/**
 * The invite code of ccclub's open club, the group offered to people who have
 * nobody to invite yet. Any other code is a secret shared among friends. This
 * one is printed in the README, so holding it proves nothing: it opens the
 * club's board, which is public, and no private member's profile.
 */
export const OPEN_CLUB_CODE = "YHAW6P";

// Claude projects directory
export const CLAUDE_PROJECTS_DIR = ".claude/projects";
export const CLAUDE_CONFIG_PROJECTS_DIR = ".config/claude/projects";
export const CLAUDE_CONFIG_DIR_ENV = "CLAUDE_CONFIG_DIR";

// Other coding agent data locations
export const CODEX_HOME_ENV = "CODEX_HOME";
export const OPENCODE_DATA_DIR_ENV = "OPENCODE_DATA_DIR";
export const AMP_DATA_DIR_ENV = "AMP_DATA_DIR";
export const PI_AGENT_DIR_ENV = "PI_AGENT_DIR";
export const GROK_HOME_ENV = "GROK_HOME";
export const GEMINI_DATA_DIR_ENV = "GEMINI_DATA_DIR";
export const ANTIGRAVITY_HOME_ENV = "ANTIGRAVITY_HOME";
/** Optional Cursor dashboard token. Otherwise the macOS Keychain item Cursor already stored is used. */
export const CURSOR_ACCESS_TOKEN_ENV = "CURSOR_ACCESS_TOKEN";

export const DEFAULT_CODEX_DIR = ".codex";
export const DEFAULT_OPENCODE_DIR = ".local/share/opencode";
export const DEFAULT_AMP_DIR = ".local/share/amp";
export const DEFAULT_PI_AGENT_SESSIONS_DIR = ".pi/agent/sessions";
export const DEFAULT_GROK_DIR = ".grok";
export const DEFAULT_GEMINI_TMP_DIR = ".gemini/tmp";
export const DEFAULT_ANTIGRAVITY_DIR = ".gemini/antigravity";
export const DEFAULT_ANTIGRAVITY_CLI_DIR = ".gemini/antigravity-cli";
export const DEFAULT_ANTIGRAVITY_IDE_DIR = ".gemini/antigravity-ide";

// CCClub config directory
export const CCCLUB_CONFIG_DIR = ".ccclub";

// Invite code length
export const INVITE_CODE_LENGTH = 6;

// Member projects — a leaderboard row has room for a handful of chips, no more.
export const MAX_PROJECTS = 5;
export const MAX_PROJECT_NAME_LENGTH = 30;
export const MAX_PROJECT_URL_LENGTH = 200;

// Subscription plan types and monthly prices (USD)
export type PlanType = "pro" | "max100" | "max200" | "api";

export const PLAN_PRICES: Record<PlanType, number> = {
  pro: 20,
  max100: 100,
  max200: 200,
  api: 0,
};

export const PLAN_LABELS: Record<PlanType, string> = {
  pro: "Pro $20",
  max100: "Max $100",
  max200: "Ultra $200",
  api: "API",
};
