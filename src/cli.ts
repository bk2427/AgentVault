#!/usr/bin/env node
import { Command } from "commander";
import fs from "node:fs";
import { getDb } from "./db/index.js";
import { Vault, type CredentialType } from "./vault/index.js";
import {
  loadConfig,
  saveConfig,
  getPassphraseFromEnv,
  APPROVAL_PORT,
  type SlackConfig,
} from "./config.js";
import { generateSalt, randomId, randomSecret, hashSecret } from "./vault/crypto.js";
import { startWebServer } from "./web/server.js";
import { compilePermissions } from "./policy/compile.js";
import { startMcpServer } from "./mcp/server.js";
import { queryAudit } from "./audit.js";
import { ask, askSecret } from "./cli/prompt.js";
import { buildMcpConfigs, cliEntryPath, HOST_HINTS } from "./integrate.js";

const program = new Command();
program.name("agentvault").description("Policy-aware credential proxy for AI agents.").version("0.1.0-poc");

async function getPassphrase(): Promise<string> {
  return getPassphraseFromEnv() || (await askSecret("Vault passphrase: "));
}

async function unlock(): Promise<{ db: ReturnType<typeof getDb>; vault: Vault }> {
  const db = getDb();
  const vault = Vault.unlock(db, await getPassphrase());
  return { db, vault };
}

// ── init ───────────────────────────────────────────────────────────────────
program
  .command("init")
  .description("Initialize AgentVault: create the vault and config.")
  .action(async () => {
    if (loadConfig()) {
      console.log("AgentVault is already initialized.");
      return;
    }
    const envPass = getPassphraseFromEnv();
    if (!envPass) {
      const pass = await askSecret("Choose a vault passphrase (never stored): ");
      const confirm = await askSecret("Confirm passphrase: ");
      if (pass !== confirm) {
        console.error("Passphrases did not match.");
        process.exit(1);
      }
    }
    saveConfig({ kdfSalt: generateSalt().toString("hex"), createdAt: new Date().toISOString() });
    getDb(); // create db + schema
    console.log("✅ Initialized. Vault and config created in ~/.agentvault/");
    console.log("   Next: `agentvault demo-setup` for a runnable example, or `agentvault vault add`.");
  });

// ── vault add ────────────────────────────────────────────────────────────────
program
  .command("vault-add")
  .description("Add an integration + its credential (encrypted at rest).")
  .action(async () => {
    const { db, vault } = await unlock();
    const id = await ask("Integration id (e.g. github_myrepo): ");
    const name = await ask("Display name: ");
    const executor = await ask("Executor [mock|github]: ");
    let config = "{}";
    if (executor === "github") {
      const owner = await ask("  GitHub owner: ");
      const repo = await ask("  GitHub repo: ");
      const branch = (await ask("  Branch [main]: ")) || "main";
      config = JSON.stringify({ owner, repo, branch });
    }
    const defaultRule = (await ask("Default rule [deny]: ")) || "deny";
    db.prepare(
      "INSERT OR REPLACE INTO integrations (id, name, executor, config, default_rule) VALUES (?,?,?,?,?)",
    ).run(id, name, executor, config, defaultRule);

    const credType = ((await ask("Credential type [api_key]: ")) || "api_key") as CredentialType;
    const valueRaw = await askSecret("Secret value (token/api key): ");
    // Store as { token: ... } so executors can read a consistent shape.
    vault.addCredential({ integrationId: id, credType, value: { token: valueRaw } });
    console.log(`✅ Stored integration "${id}" with an encrypted credential.`);
  });

// ── vault list ─────────────────────────────────────────────────────────────
program
  .command("vault-list")
  .description("List integrations (no secrets shown).")
  .action(() => {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT i.id, i.name, i.executor, i.default_rule,
                (SELECT cred_type FROM credentials c WHERE c.integration_id = i.id) AS cred_type
         FROM integrations i ORDER BY i.id`,
      )
      .all() as Array<Record<string, string>>;
    if (!rows.length) return console.log("No integrations yet.");
    for (const r of rows) {
      console.log(`${r.id}\t${r.name}\t[${r.executor}]\tdefault=${r.default_rule}\tcred=${r.cred_type ?? "none"}`);
    }
  });

// ── policy ───────────────────────────────────────────────────────────────────
const policy = program.command("policy").description("Manage policy rules.");

policy
  .command("show <integration>")
  .description("Print rules for an integration in priority order.")
  .action((integration: string) => {
    const db = getDb();
    const def = db.prepare("SELECT default_rule FROM integrations WHERE id = ?").get(integration) as
      | { default_rule: string }
      | undefined;
    if (!def) return console.error(`Unknown integration "${integration}".`);
    const rules = db
      .prepare("SELECT * FROM policy_rules WHERE integration_id = ? ORDER BY priority ASC")
      .all(integration) as Array<Record<string, unknown>>;
    console.log(`Integration: ${integration}  (default: ${def.default_rule})`);
    for (const r of rules) {
      console.log(
        `  #${r.priority} ${r.action_pattern}${r.resource_pattern ? ` on ${r.resource_pattern}` : ""}` +
          `${r.condition_expr ? ` if ${r.condition_expr}` : ""} → ${r.decision}` +
          `${r.description ? `  (${r.description})` : ""}`,
      );
    }
  });

policy
  .command("set-default <integration> <decision>")
  .description("Set the catch-all decision (allow|deny|require_approval).")
  .action((integration: string, decision: string) => {
    const db = getDb();
    db.prepare("UPDATE integrations SET default_rule = ? WHERE id = ?").run(decision, integration);
    console.log(`Default rule for ${integration} set to ${decision}.`);
  });

policy
  .command("import <integration> <file>")
  .description("Load policy rules from a JSON file (see examples/policies).")
  .action((integration: string, file: string) => {
    const db = getDb();
    const spec = JSON.parse(fs.readFileSync(file, "utf8")) as {
      default_rule?: string;
      rules: Array<{
        priority: number;
        action_pattern: string;
        resource_pattern?: string;
        condition_expr?: unknown;
        decision: string;
        description?: string;
      }>;
    };
    if (spec.default_rule) {
      db.prepare("UPDATE integrations SET default_rule = ? WHERE id = ?").run(spec.default_rule, integration);
    }
    db.prepare("DELETE FROM policy_rules WHERE integration_id = ?").run(integration);
    const insert = db.prepare(
      `INSERT INTO policy_rules
         (id, integration_id, priority, action_pattern, resource_pattern, condition_expr, decision, description)
       VALUES (?,?,?,?,?,?,?,?)`,
    );
    for (const r of spec.rules) {
      insert.run(
        randomId("rule"),
        integration,
        r.priority,
        r.action_pattern,
        r.resource_pattern ?? null,
        r.condition_expr ? JSON.stringify(r.condition_expr) : null,
        r.decision,
        r.description ?? null,
      );
    }
    console.log(`✅ Imported ${spec.rules.length} rules for ${integration}.`);
  });

// ── agent ────────────────────────────────────────────────────────────────────
const agent = program.command("agent").description("Manage registered agents.");

agent
  .command("add <name>")
  .description("Register an agent. Prints its id + secret (shown once).")
  .action((name: string) => {
    const db = getDb();
    const id = randomId("ag");
    const secret = randomSecret();
    db.prepare("INSERT INTO agents (id, secret_hash, name) VALUES (?,?,?)").run(
      id,
      hashSecret(secret),
      name,
    );
    console.log(`✅ Agent "${name}" registered.`);
    console.log(`   AGENTVAULT_AGENT_ID=${id}`);
    console.log(`   AGENTVAULT_AGENT_SECRET=${secret}`);
    console.log("   Put these in your MCP server's environment. The secret is not stored in plaintext.");
  });

agent
  .command("list")
  .description("List registered agents.")
  .action(() => {
    const db = getDb();
    const rows = db.prepare("SELECT id, name, revoked, last_seen FROM agents ORDER BY name").all() as Array<
      Record<string, unknown>
    >;
    if (!rows.length) return console.log("No agents registered.");
    for (const r of rows) {
      console.log(`${r.id}\t${r.name}\t${r.revoked ? "REVOKED" : "active"}\tlast_seen=${r.last_seen ?? "never"}`);
    }
  });

agent
  .command("revoke <id>")
  .description("Revoke an agent's access.")
  .action((id: string) => {
    getDb().prepare("UPDATE agents SET revoked = 1 WHERE id = ?").run(id);
    console.log(`Agent ${id} revoked.`);
  });

// ── log ──────────────────────────────────────────────────────────────────────
program
  .command("log")
  .description("Show recent audit log entries.")
  .option("--integration <id>", "filter by integration")
  .option("--decision <decision>", "filter by decision")
  .option("--limit <n>", "max entries", "30")
  .action((opts: { integration?: string; decision?: string; limit: string }) => {
    const db = getDb();
    const entries = queryAudit(db, {
      integrationId: opts.integration,
      decision: opts.decision,
      limit: Number(opts.limit),
    }) as Array<Record<string, unknown>>;
    for (const e of entries.reverse()) {
      console.log(
        `${e.timestamp}  ${String(e.decision).toUpperCase().padEnd(8)} ${e.integration_id}/${e.action}` +
          `${e.resource ? ` ${e.resource}` : ""}  by ${e.decided_by}${e.note ? `  — ${e.note}` : ""}`,
      );
    }
  });

// ── server ─────────────────────────────────────────────────────────────────────
program
  .command("server")
  .description("Start the MCP server (stdio) + the local vault UI / approvals web app.")
  .action(async () => {
    const { db, vault } = await unlock();
    startWebServer(db, vault);
    await startMcpServer(db, vault);
  });

// ── ui (start just the vault web app — no MCP) ───────────────────────────────
program
  .command("ui")
  .description("Start only the local vault UI / approvals web app (no MCP server).")
  .action(async () => {
    const { db, vault } = await unlock();
    startWebServer(db, vault);
    console.log(`Vault UI running at http://localhost:${APPROVAL_PORT} (Ctrl-C to stop).`);
  });

// ── demo-setup ───────────────────────────────────────────────────────────────
program
  .command("demo-setup")
  .description("Create a ready-to-run mock integration, policy, and demo agent.")
  .action(async () => {
    const { db, vault } = await unlock();
    db.prepare(
      "INSERT OR REPLACE INTO integrations (id, name, executor, config, login, default_rule) VALUES (?,?,?,?,?,?)",
    ).run("mock_drive", "Mock Drive", "mock", "{}", "user@keeperdemo.io", "deny");
    vault.addCredential({
      integrationId: "mock_drive",
      credType: "custom",
      value: { login: "user@keeperdemo.io", secret: "mock-token-not-a-real-secret" },
    });
    // read=allow, write=require_approval, protect secrets on (blocks .env etc.)
    compilePermissions(db, "mock_drive", {
      read: "allow",
      write: "require_approval",
      protectSecrets: true,
      advanced: "",
    });

    const id = randomId("ag");
    const secret = randomSecret();
    db.prepare("INSERT INTO agents (id, secret_hash, name) VALUES (?,?,?)").run(
      id,
      hashSecret(secret),
      "demo-agent",
    );
    console.log("✅ Demo ready. Integration 'mock_drive' with read=allow, edit=approval, delete=deny, .env=deny.\n");
    console.log("Run the server with these env vars set:");
    console.log(`   export AGENTVAULT_AGENT_ID=${id}`);
    console.log(`   export AGENTVAULT_AGENT_SECRET=${secret}`);
    console.log(`   export AGENTVAULT_PASSPHRASE=<your passphrase>`);
    console.log("   agentvault server");
  });

// ── shared helpers ───────────────────────────────────────────────────────────
function registerAgent(db: ReturnType<typeof getDb>, name: string): { id: string; secret: string } {
  const id = randomId("ag");
  const secret = randomSecret();
  db.prepare("INSERT INTO agents (id, secret_hash, name) VALUES (?,?,?)").run(id, hashSecret(secret), name);
  return { id, secret };
}

function printConfigs(agentId: string, agentSecret: string, passphrase: string, host?: string): void {
  const entry = cliEntryPath();
  const cfg = buildMcpConfigs({ entry, agentId, agentSecret, passphrase });
  const blocks: Record<string, string> = {
    "claude-desktop": cfg.claudeDesktop,
    cursor: cfg.cursor,
    "claude-code": cfg.claudeCode,
    codex: cfg.codex,
  };
  const hosts = host ? [host] : Object.keys(blocks);
  for (const h of hosts) {
    if (!blocks[h]) {
      console.error(`Unknown host "${h}". Options: claude-desktop, cursor, claude-code, codex.`);
      continue;
    }
    console.log(`\n━━━ ${HOST_HINTS[h]} ━━━\n`);
    console.log(blocks[h]);
  }
  if (!fs.existsSync(entry)) {
    console.log(
      `\n⚠️  ${entry} does not exist yet — run \`npm run build\` so the host can launch the server.`,
    );
  }
}

// ── setup (one-shot onboarding) ──────────────────────────────────────────────
program
  .command("setup")
  .description("One-shot onboarding: initialize, register an agent, and print IDE/agent config.")
  .option("--name <name>", "agent name", "my-agent")
  .option("--demo", "also create the offline mock_drive demo integration")
  .action(async (opts: { name: string; demo?: boolean }) => {
    let passphrase = getPassphraseFromEnv() || "";
    if (!loadConfig()) {
      if (!passphrase) {
        passphrase = await askSecret("Choose a vault passphrase (never stored): ");
        const confirm = await askSecret("Confirm passphrase: ");
        if (passphrase !== confirm) {
          console.error("Passphrases did not match.");
          process.exit(1);
        }
      }
      saveConfig({ kdfSalt: generateSalt().toString("hex"), createdAt: new Date().toISOString() });
      console.log("✅ Vault initialized.");
    } else if (!passphrase) {
      passphrase = await askSecret("Vault passphrase: ");
    }

    const db = getDb();
    const vault = Vault.unlock(db, passphrase); // validate passphrase early

    if (opts.demo) {
      db.prepare(
        "INSERT OR REPLACE INTO integrations (id, name, executor, config, login, default_rule) VALUES (?,?,?,?,?,?)",
      ).run("mock_drive", "Mock Drive", "mock", "{}", "user@keeperdemo.io", "deny");
      vault.addCredential({
        integrationId: "mock_drive",
        credType: "custom",
        value: { login: "user@keeperdemo.io", secret: "mock-token-not-a-real-secret" },
      });
      compilePermissions(db, "mock_drive", { read: "allow", write: "require_approval", protectSecrets: true, advanced: "" });
      console.log("✅ Demo integration 'mock_drive' created.");
    }

    const agent = registerAgent(db, opts.name);
    console.log(`✅ Agent "${opts.name}" registered (id ${agent.id}).`);
    console.log("\nPaste ONE of the following into your agent host:");
    printConfigs(agent.id, agent.secret, passphrase);
    console.log("\nThen start the vault UI to manage permissions:  agentvault ui");
    console.log(`Open it at http://localhost:${APPROVAL_PORT}\n`);
  });

// ── mcp-config (print config for an existing/new agent) ──────────────────────
program
  .command("mcp-config")
  .description("Print MCP config to integrate AgentVault into an IDE/agent host.")
  .option("--host <host>", "claude-desktop | cursor | claude-code | codex (default: all)")
  .option("--agent-id <id>", "use an existing agent id (requires --agent-secret)")
  .option("--agent-secret <secret>", "the agent secret matching --agent-id")
  .option("--name <name>", "name for a newly-registered agent", "my-agent")
  .action(async (opts: { host?: string; agentId?: string; agentSecret?: string; name: string }) => {
    const db = getDb();
    const passphrase = getPassphraseFromEnv() || (await askSecret("Vault passphrase: "));
    Vault.unlock(db, passphrase);
    let agentId = opts.agentId;
    let agentSecret = opts.agentSecret;
    if (!agentId || !agentSecret) {
      const agent = registerAgent(db, opts.name);
      agentId = agent.id;
      agentSecret = agent.secret;
      console.log(`Registered a new agent "${opts.name}" (id ${agentId}).`);
    }
    printConfigs(agentId, agentSecret, passphrase, opts.host);
  });

// ── doctor (sanity checks) ────────────────────────────────────────────────────
program
  .command("doctor")
  .description("Check that AgentVault is set up correctly.")
  .action(() => {
    const ok = (b: boolean) => (b ? "✅" : "❌");
    const cfg = loadConfig();
    console.log(`${ok(!!cfg)} Vault initialized (config.json present)`);
    console.log(`${ok(fs.existsSync(cliEntryPath()))} Built CLI present at ${cliEntryPath()}`);
    if (cfg) {
      const db = getDb();
      const agents = (db.prepare("SELECT COUNT(*) c FROM agents WHERE revoked = 0").get() as { c: number }).c;
      const integ = (db.prepare("SELECT COUNT(*) c FROM integrations").get() as { c: number }).c;
      console.log(`${ok(agents > 0)} Registered agents: ${agents}`);
      console.log(`${ok(integ > 0)} Integrations: ${integ}`);
      const slack = cfg.slack;
      if (slack) {
        const sockOk = slack.mode === "webhook" || (!!slack.botToken && !!slack.appToken && !!slack.channel);
        console.log(`${ok(sockOk)} Slack notifier: ${slack.mode}${slack.channel ? ` → ${slack.channel}` : ""}`);
      } else {
        console.log("•  Slack notifier: not configured (local approval page only)");
      }
    }
  });

// ── slack ──────────────────────────────────────────────────────────────────────
const slack = program.command("slack").description("Configure Slack human-in-the-loop approvals.");

slack
  .command("configure")
  .description("Set up Slack notifications for approval requests. Use flags to script it, or run interactively.")
  .option("--mode <mode>", "socket | webhook")
  .option("--bot-token <token>", "xoxb-… bot token (socket mode)")
  .option("--app-token <token>", "xapp-… app-level token (socket mode)")
  .option("--channel <channel>", "channel id or name (socket mode)")
  .option("--webhook-url <url>", "incoming webhook URL (webhook mode)")
  .action(async (opts: { mode?: string; botToken?: string; appToken?: string; channel?: string; webhookUrl?: string }) => {
    if (!loadConfig()) {
      console.error("Run `agentvault init` or `agentvault setup` first.");
      process.exit(1);
    }
    let mode = opts.mode;
    if (!mode) {
      console.log("Slack mode:");
      console.log("  1) Socket Mode  — Approve/Deny buttons inside Slack (needs bot + app token, no public URL)");
      console.log("  2) Webhook      — notify-only message with a link to the local approval page");
      mode = (await ask("Choose [1/2]: ")) === "2" ? "webhook" : "socket";
    }
    const slackCfg: SlackConfig = { mode: mode === "webhook" ? "webhook" : "socket" };
    if (slackCfg.mode === "socket") {
      slackCfg.botToken = opts.botToken || (await askSecret("Bot token (xoxb-…): "));
      slackCfg.appToken = opts.appToken || (await askSecret("App-level token (xapp-…, scope connections:write): "));
      slackCfg.channel = opts.channel || (await ask("Channel id or name (e.g. #agent-approvals): "));
    } else {
      slackCfg.webhookUrl = opts.webhookUrl || (await askSecret("Incoming webhook URL: "));
    }
    const cfg = loadConfig()!;
    saveConfig({ ...cfg, slack: slackCfg });
    console.log("✅ Slack configured. It activates when you run `agentvault server` or `agentvault ui`.");
    console.log("   Test it with: agentvault slack test");
  });

slack
  .command("test")
  .description("Post a sample approval request to Slack.")
  .action(async () => {
    const cfg = loadConfig();
    if (!cfg?.slack) {
      console.error("Slack is not configured. Run `agentvault slack configure`.");
      process.exit(1);
    }
    const { postApproval } = await import("./notifier/slack.js");
    const now = new Date();
    const sample = {
      id: "test-" + randomId("req"),
      agent_id: "my-agent",
      integration_id: "mock_drive",
      action: "edit_file",
      resource: "Q2 Report.docx",
      reason: "AgentVault Slack test message.",
      metadata: null,
      payload: null,
      status: "pending" as const,
      decided_by: null,
      decided_at: null,
      human_note: null,
      result: null,
      executed: 0,
      expires_at: new Date(now.getTime() + 600000).toISOString(),
      created_at: now.toISOString(),
    };
    try {
      await postApproval(cfg.slack, sample, `http://localhost:${APPROVAL_PORT}/`);
      console.log("✅ Sent. Check your Slack channel. (Buttons work only when the server is running in Socket Mode.)");
    } catch (err) {
      console.error(`❌ Slack send failed: ${(err as Error).message}`);
      process.exit(1);
    }
  });

slack
  .command("disable")
  .description("Remove Slack configuration.")
  .action(() => {
    const cfg = loadConfig();
    if (!cfg) return;
    delete cfg.slack;
    saveConfig(cfg);
    console.log("Slack notifier disabled.");
  });

program.parseAsync(process.argv);
