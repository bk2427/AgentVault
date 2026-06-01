import type { Executor, ExecuteContext, ExecuteResult } from "./types.js";

/**
 * Mock executor — lets the full request → policy → approval → execute loop run
 * with zero external setup. It simulates a tiny "document store" so demos and
 * tests can exercise read/edit/delete actions end to end.
 *
 * It proves the proxy model: notice that the secret is fetched here and used to
 * "authorize" the simulated call, but is never placed in the result returned to
 * the agent.
 */
const fakeStore: Record<string, string> = {
  "Q2 Report.docx": "Revenue: $1.2M. Section 3 pending update.",
  "notes.txt": "Remember to water the plants.",
  ".env": "SECRET_API_KEY=do-not-touch",
};

export const mockExecutor: Executor = {
  name: "mock",

  async execute(ctx: ExecuteContext): Promise<ExecuteResult> {
    const secret = ctx.getSecret();
    if (!secret) {
      return { ok: false, error: "No credential configured for this integration." };
    }
    const resource = ctx.resource ?? "";

    switch (ctx.action) {
      case "read_file": {
        const content = fakeStore[resource];
        if (content === undefined) return { ok: false, error: `No such file: ${resource}` };
        return { ok: true, data: { resource, content } };
      }
      case "edit_file": {
        const newContent = String(ctx.payload?.content ?? "");
        fakeStore[resource] = newContent;
        return { ok: true, data: { resource, status: "updated", bytes: newContent.length } };
      }
      case "delete_file": {
        delete fakeStore[resource];
        return { ok: true, data: { resource, status: "deleted" } };
      }
      default:
        return { ok: false, error: `Mock executor does not support action "${ctx.action}".` };
    }
  },
};
