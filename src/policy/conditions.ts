/**
 * Simple JSON condition evaluator. A condition compares a field from the
 * request metadata against a value. Conditions are evaluated natively (no LLM)
 * so allow/deny decisions stay well under the latency budget.
 *
 * Examples:
 *   { "field": "amount", "op": "lt", "value": 50 }
 *   { "field": "amount", "op": "between", "value": [50, 500] }
 *   { "field": "channel", "op": "in", "value": ["#general"] }
 */

export type ConditionOp =
  | "eq"
  | "neq"
  | "lt"
  | "lte"
  | "gt"
  | "gte"
  | "between"
  | "in"
  | "not_in"
  | "matches";

export interface Condition {
  field: string;
  op: ConditionOp;
  value: unknown;
}

export function evaluateCondition(
  condition: Condition,
  metadata: Record<string, unknown> | undefined,
): boolean {
  const actual = metadata?.[condition.field];
  const { op, value } = condition;

  switch (op) {
    case "eq":
      return actual === value;
    case "neq":
      return actual !== value;
    case "lt":
      return num(actual) < num(value);
    case "lte":
      return num(actual) <= num(value);
    case "gt":
      return num(actual) > num(value);
    case "gte":
      return num(actual) >= num(value);
    case "between": {
      const [lo, hi] = value as [number, number];
      return num(actual) >= num(lo) && num(actual) <= num(hi);
    }
    case "in":
      return Array.isArray(value) && value.includes(actual);
    case "not_in":
      return Array.isArray(value) && !value.includes(actual);
    case "matches":
      return typeof actual === "string" && new RegExp(String(value)).test(actual);
    default:
      throw new Error(`Unknown condition operator: ${op as string}`);
  }
}

function num(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  if (Number.isNaN(n)) {
    throw new Error(`Condition expected a number but got: ${JSON.stringify(v)}`);
  }
  return n;
}
