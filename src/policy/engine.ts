import type Database from "better-sqlite3";
import { globMatch } from "./matcher.js";
import { evaluateCondition, type Condition } from "./conditions.js";

export type Decision = "allow" | "deny" | "require_approval";

export interface PolicyRule {
  id: string;
  priority: number;
  actionPattern: string;
  resourcePattern: string | null;
  conditionExpr: Condition | null;
  decision: Decision;
  description: string | null;
}

export interface EvalRequest {
  integrationId: string;
  action: string;
  resource?: string;
  metadata?: Record<string, unknown>;
}

export interface EvalResult {
  decision: Decision;
  matchedRuleId: string | null;
  reason: string;
}

interface RuleRow {
  id: string;
  priority: number;
  action_pattern: string;
  resource_pattern: string | null;
  condition_expr: string | null;
  decision: Decision;
  description: string | null;
}

/**
 * Evaluate a request against an integration's policy. Rules are checked in
 * priority order (ascending); the first fully-matching rule wins. If no rule
 * matches, the integration's default_rule applies (default: deny).
 */
export function evaluate(db: Database.Database, req: EvalRequest): EvalResult {
  const integration = db
    .prepare("SELECT default_rule FROM integrations WHERE id = ?")
    .get(req.integrationId) as { default_rule: Decision } | undefined;

  if (!integration) {
    return {
      decision: "deny",
      matchedRuleId: null,
      reason: `Unknown integration "${req.integrationId}".`,
    };
  }

  const rows = db
    .prepare(
      "SELECT * FROM policy_rules WHERE integration_id = ? ORDER BY priority ASC",
    )
    .all(req.integrationId) as RuleRow[];

  for (const row of rows) {
    if (!globMatch(row.action_pattern, req.action)) continue;

    if (row.resource_pattern !== null) {
      if (req.resource === undefined) continue;
      if (!globMatch(row.resource_pattern, req.resource)) continue;
    }

    if (row.condition_expr !== null) {
      const condition = JSON.parse(row.condition_expr) as Condition;
      if (!evaluateCondition(condition, req.metadata)) continue;
    }

    return {
      decision: row.decision,
      matchedRuleId: row.id,
      reason:
        row.description ||
        `Matched rule #${row.priority} (${row.action_pattern}${
          row.resource_pattern ? ` on ${row.resource_pattern}` : ""
        }) → ${row.decision}.`,
    };
  }

  return {
    decision: integration.default_rule,
    matchedRuleId: null,
    reason: `No rule matched; applied default policy → ${integration.default_rule}.`,
  };
}
