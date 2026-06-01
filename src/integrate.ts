import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/** Absolute path to the built CLI entry (dist/cli.js), regardless of how we were invoked. */
export function cliEntryPath(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  // Walk up to the package root (the dir containing package.json).
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, "package.json"))) break;
    dir = path.dirname(dir);
  }
  return path.join(dir, "dist", "cli.js");
}

export interface ConfigParams {
  entry: string;
  agentId: string;
  agentSecret: string;
  passphrase: string;
  node?: string;
}

export interface McpConfigs {
  claudeDesktop: string;
  cursor: string;
  claudeCode: string;
  codex: string;
  configFile: object;
}

/**
 * Build copy-paste MCP server configuration for the common agent hosts. Every
 * host launches the same stdio server (`node dist/cli.js server`) with the
 * agent identity + vault passphrase supplied via environment variables.
 */
export function buildMcpConfigs(p: ConfigParams): McpConfigs {
  const node = p.node || process.execPath;
  const env = {
    AGENTVAULT_AGENT_ID: p.agentId,
    AGENTVAULT_AGENT_SECRET: p.agentSecret,
    AGENTVAULT_PASSPHRASE: p.passphrase,
  };
  const serverEntry = { command: node, args: [p.entry, "server"], env };
  const jsonBlock = { mcpServers: { agentvault: serverEntry } };

  const claudeCode = [
    "claude mcp add agentvault \\",
    `  --env AGENTVAULT_AGENT_ID=${p.agentId} \\`,
    `  --env AGENTVAULT_AGENT_SECRET=${p.agentSecret} \\`,
    `  --env AGENTVAULT_PASSPHRASE='${p.passphrase}' \\`,
    `  -- ${node} ${p.entry} server`,
  ].join("\n");

  const codex = [
    "[mcp_servers.agentvault]",
    `command = ${JSON.stringify(node)}`,
    `args = ${JSON.stringify([p.entry, "server"])}`,
    "",
    "[mcp_servers.agentvault.env]",
    `AGENTVAULT_AGENT_ID = ${JSON.stringify(p.agentId)}`,
    `AGENTVAULT_AGENT_SECRET = ${JSON.stringify(p.agentSecret)}`,
    `AGENTVAULT_PASSPHRASE = ${JSON.stringify(p.passphrase)}`,
  ].join("\n");

  return {
    claudeDesktop: JSON.stringify(jsonBlock, null, 2),
    cursor: JSON.stringify(jsonBlock, null, 2),
    claudeCode,
    codex,
    configFile: jsonBlock,
  };
}

export const HOST_HINTS: Record<string, string> = {
  "claude-desktop":
    "Claude Desktop → Settings → Developer → Edit Config (claude_desktop_config.json). Merge this into mcpServers:",
  cursor: "Cursor → Settings → MCP → Add. Or edit ~/.cursor/mcp.json and merge:",
  "claude-code": "Claude Code → run this command in your project (or add to .mcp.json):",
  codex: "Codex CLI → add to ~/.codex/config.toml:",
};
