import os from "node:os";
import path from "node:path";
import fs from "node:fs";

/** Root directory for all AgentVault local state. Override with AGENTVAULT_HOME. */
export const AGENTVAULT_HOME =
  process.env.AGENTVAULT_HOME || path.join(os.homedir(), ".agentvault");

export const DB_PATH = path.join(AGENTVAULT_HOME, "vault.db");
export const CONFIG_PATH = path.join(AGENTVAULT_HOME, "config.json");

/** Port for the local human-in-the-loop approval web page. */
export const APPROVAL_PORT = Number(process.env.AGENTVAULT_APPROVAL_PORT || 9876);

/** Default time a require_approval request waits before resolving as denied. */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

export interface SlackConfig {
  /** "socket" = interactive Approve/Deny buttons (needs bot + app token, no public URL).
   *  "webhook" = notify-only message with a link back to the local approval page. */
  mode: "socket" | "webhook";
  /** Incoming webhook URL (webhook mode). */
  webhookUrl?: string;
  /** Bot token, xoxb-… (socket mode). */
  botToken?: string;
  /** App-level token, xapp-… with connections:write (socket mode). */
  appToken?: string;
  /** Channel id or name to post approval requests to. */
  channel?: string;
}

export interface AgentVaultConfig {
  /** KDF salt (hex) generated at init; combined with the passphrase to derive the master key. */
  kdfSalt: string;
  createdAt: string;
  /** Optional Slack human-in-the-loop notifier. */
  slack?: SlackConfig;
}

export function ensureHome(): void {
  if (!fs.existsSync(AGENTVAULT_HOME)) {
    fs.mkdirSync(AGENTVAULT_HOME, { recursive: true, mode: 0o700 });
  }
}

export function loadConfig(): AgentVaultConfig | null {
  if (!fs.existsSync(CONFIG_PATH)) return null;
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as AgentVaultConfig;
}

export function saveConfig(config: AgentVaultConfig): void {
  ensureHome();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 });
}

/**
 * The vault passphrase. In interactive CLI use it is prompted. For the
 * MCP server (spawned non-interactively by an agent host like Claude Desktop)
 * it is read from AGENTVAULT_PASSPHRASE. Production would use the OS keychain
 * (see PRD open question #3); this is the POC simplification.
 */
export function getPassphraseFromEnv(): string | null {
  return process.env.AGENTVAULT_PASSPHRASE || null;
}
