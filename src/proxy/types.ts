/**
 * A proxy executor performs an action against an external service ON BEHALF of
 * the agent, using credentials it fetches from the vault at call time. The agent
 * never receives the raw credential — this is the core of AgentVault's security
 * model. Even if an agent is compromised, it can only ask the proxy to perform
 * actions the policy permits; it cannot exfiltrate the key.
 */

export interface ExecuteContext {
  integrationId: string;
  action: string;
  resource?: string;
  metadata?: Record<string, unknown>;
  /** Arbitrary action data supplied by the agent (e.g. file content for a write). */
  payload?: Record<string, unknown>;
  /** Non-secret per-integration config (e.g. github owner/repo). */
  config: Record<string, unknown>;
  /** Decrypts the integration's secret. Call only at execution time. */
  getSecret: () => Record<string, unknown> | null;
}

export interface ExecuteResult {
  ok: boolean;
  /** Data returned to the agent (never contains the raw credential). */
  data?: unknown;
  error?: string;
}

export interface Executor {
  name: string;
  /**
   * Optionally veto an action regardless of policy (a hard safety floor enforced
   * at the API boundary). Returns null to allow, or a reason string to block.
   */
  guard?(ctx: Pick<ExecuteContext, "action" | "resource" | "metadata">): string | null;
  execute(ctx: ExecuteContext): Promise<ExecuteResult>;
}
