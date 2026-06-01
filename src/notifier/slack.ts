import { WebClient } from "@slack/web-api";
import { SocketModeClient } from "@slack/socket-mode";
import type Database from "better-sqlite3";
import type { SlackConfig } from "../config.js";
import type { ApprovalRequest } from "./store.js";
import { resolveApproval, getApproval } from "./store.js";
import { audit } from "../audit.js";

/** Block Kit message describing an approval request. */
function buildBlocks(req: ApprovalRequest, approvalUrl: string, interactive: boolean) {
  const fields = [
    `*Agent:*\n${req.agent_id}`,
    `*Integration:*\n${req.integration_id}`,
    `*Action:*\n${req.action}`,
    `*Resource:*\n${req.resource ?? "—"}`,
  ];
  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: "🔐 AgentVault Approval Request" } },
    { type: "section", fields: fields.map((t) => ({ type: "mrkdwn", text: t })) },
  ];
  if (req.reason) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `*Reason:*\n${req.reason}` } });
  }
  if (req.metadata) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `*Details:* \`${req.metadata}\`` },
    });
  }
  if (interactive) {
    blocks.push({
      type: "actions",
      block_id: "agentvault_decision",
      elements: [
        {
          type: "button",
          style: "primary",
          text: { type: "plain_text", text: "✅ Approve" },
          action_id: "agentvault_approve",
          value: req.id,
        },
        {
          type: "button",
          style: "danger",
          text: { type: "plain_text", text: "❌ Deny" },
          action_id: "agentvault_deny",
          value: req.id,
        },
      ],
    });
  } else {
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "Open approval page" },
          url: approvalUrl,
        },
      ],
    });
  }
  blocks.push({
    type: "context",
    elements: [{ type: "mrkdwn", text: `Expires ${req.expires_at} · request \`${req.id}\`` }],
  });
  return blocks;
}

export interface SlackPostResult {
  channel?: string;
  ts?: string;
}

/** Post an approval request to Slack. Returns message coordinates for later update. */
export async function postApproval(
  config: SlackConfig,
  req: ApprovalRequest,
  approvalUrl: string,
): Promise<SlackPostResult> {
  if (config.mode === "socket" && config.botToken) {
    const web = new WebClient(config.botToken);
    const res = await web.chat.postMessage({
      channel: config.channel || "",
      text: `AgentVault approval needed: ${req.action} on ${req.integration_id}`,
      blocks: buildBlocks(req, approvalUrl, true) as never,
    });
    return { channel: res.channel, ts: res.ts };
  }
  // webhook (notify-only)
  if (config.webhookUrl) {
    const res = await fetch(config.webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: `AgentVault approval needed: ${req.action} on ${req.integration_id}`,
        blocks: buildBlocks(req, approvalUrl, false),
      }),
    });
    if (!res.ok) {
      throw new Error(`Slack webhook returned ${res.status}: ${await res.text().catch(() => "")}`);
    }
  }
  return {};
}

/** Update a previously-posted message to reflect the resolved decision. */
async function updateMessage(
  config: SlackConfig,
  channel: string,
  ts: string,
  text: string,
): Promise<void> {
  if (!config.botToken) return;
  const web = new WebClient(config.botToken);
  await web.chat.update({
    channel,
    ts,
    text,
    blocks: [{ type: "section", text: { type: "mrkdwn", text } }] as never,
  });
}

/**
 * Start a Socket Mode listener that handles Approve/Deny button clicks from
 * Slack and resolves the corresponding approval request. No public URL needed.
 */
export function startSocketMode(
  db: Database.Database,
  config: SlackConfig,
  msgIndex: Map<string, SlackPostResult>,
): SocketModeClient | null {
  if (config.mode !== "socket" || !config.appToken || !config.botToken) return null;

  const socket = new SocketModeClient({ appToken: config.appToken });

  socket.on("interactive", async ({ ack, body }: { ack: () => Promise<void>; body: any }) => {
    await ack();
    if (body.type !== "block_actions") return;
    const action = body.actions?.[0];
    if (!action) return;
    const approve = action.action_id === "agentvault_approve";
    const deny = action.action_id === "agentvault_deny";
    if (!approve && !deny) return;

    const requestId: string = action.value;
    const user = body.user?.username || body.user?.id || "slack-user";
    const status = approve ? "approved" : "denied";
    const request = getApproval(db, requestId);
    if (!request) return;

    const changed = resolveApproval(db, requestId, status, `human:${user}`);
    if (changed) {
      audit(db, {
        agentId: request.agent_id,
        integrationId: request.integration_id,
        action: request.action,
        resource: request.resource ?? undefined,
        decision: approve ? "approved" : "deny",
        decidedBy: `human:${user}`,
        requestId,
      });
    }

    const verb = approve ? "✅ Approved" : "❌ Denied";
    const summary = `${verb} by *${user}* — ${request.action} on \`${request.integration_id}\`${
      request.resource ? ` (${request.resource})` : ""
    }`;
    const channel = body.container?.channel_id || msgIndex.get(requestId)?.channel;
    const ts = body.container?.message_ts || msgIndex.get(requestId)?.ts;
    if (channel && ts) await updateMessage(config, channel, ts, summary).catch(() => {});
  });

  socket.start().catch((err: Error) => {
    console.error(`[agentvault] Slack Socket Mode failed to start: ${err.message}`);
  });
  return socket;
}
