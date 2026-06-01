import type Database from "better-sqlite3";
import type { SlackConfig } from "../config.js";
import { APPROVAL_PORT, loadConfig } from "../config.js";
import type { ApprovalRequest } from "./store.js";
import { postApproval, startSocketMode, type SlackPostResult } from "./slack.js";

/**
 * Process-wide notifier. Initialized once when the server starts; the
 * orchestrator calls notifyApproval() whenever a request needs human sign-off.
 * If Slack isn't configured, everything is a no-op and the local web page
 * remains the way to approve.
 */
interface NotifierState {
  slack?: SlackConfig;
  socket?: ReturnType<typeof startSocketMode>;
  // requestId -> Slack message coordinates, so we could update messages later.
  messages: Map<string, SlackPostResult>;
}

let state: NotifierState | null = null;

export function initNotifier(db: Database.Database): void {
  const config = loadConfig();
  const messages = new Map<string, SlackPostResult>();
  const slack = config?.slack;
  const socket = slack ? startSocketMode(db, slack, messages) : undefined;
  state = { slack, socket, messages };
  if (slack) {
    const mode = slack.mode === "socket" ? "Socket Mode (interactive buttons)" : "webhook (notify-only)";
    console.error(`[agentvault] Slack notifier active → ${mode}, channel: ${slack.channel ?? "—"}`);
  }
}

export async function notifyApproval(approval: ApprovalRequest): Promise<void> {
  if (!state?.slack) return;
  const approvalUrl = `http://localhost:${APPROVAL_PORT}/`;
  try {
    const result = await postApproval(state.slack, approval, approvalUrl);
    if (result.ts) state.messages.set(approval.id, result);
  } catch (err) {
    // Never let a notifier failure approve something — just log it.
    console.error(`[agentvault] Slack notify failed: ${(err as Error).message}`);
  }
}

export function stopNotifier(): void {
  void state?.socket?.disconnect?.();
  state = null;
}
