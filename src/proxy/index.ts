import type { Executor } from "./types.js";
import { mockExecutor } from "./mock.js";
import { githubExecutor } from "./github.js";

const registry: Record<string, Executor> = {
  mock: mockExecutor,
  github: githubExecutor,
};

export function getExecutor(name: string): Executor | null {
  return registry[name] ?? null;
}

export type { Executor, ExecuteContext, ExecuteResult } from "./types.js";
