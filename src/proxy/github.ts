import type { Executor, ExecuteContext, ExecuteResult } from "./types.js";

/**
 * GitHub executor. Performs real GitHub REST calls on the agent's behalf using
 * a token fetched from the vault at call time. The agent supplies an action and
 * resource (file path); it never sees the token.
 *
 * Config (non-secret, stored on the integration): { owner, repo, branch? }
 * Secret (in vault):                               { token: "ghp_..." }
 *
 * Supported actions:
 *   - read_file:  GET contents of a path
 *   - edit_file / push_commit: create or update a file at a path with payload.content
 */
const GH_API = "https://api.github.com";

export const githubExecutor: Executor = {
  name: "github",

  /**
   * Hard safety floor enforced at the API boundary, independent of policy rules.
   * Even if a policy rule were misconfigured to allow it, the proxy refuses to
   * touch obvious secret files. This is the belt to the policy engine's braces.
   */
  guard(ctx) {
    const r = (ctx.resource ?? "").toLowerCase();
    const base = r.split("/").pop() ?? r;
    if (base === ".env" || base.startsWith(".env.") || base.endsWith(".env")) {
      return "Proxy safety floor: access to .env files is never permitted.";
    }
    return null;
  },

  async execute(ctx: ExecuteContext): Promise<ExecuteResult> {
    const secret = ctx.getSecret();
    const token = (secret?.secret ?? secret?.token ?? secret?.password) as string | undefined;
    if (!token) {
      return { ok: false, error: "No GitHub token configured for this integration." };
    }

    const owner = String(ctx.config.owner ?? "");
    const repo = String(ctx.config.repo ?? "");
    const branch = String(ctx.config.branch ?? "main");
    const path = ctx.resource ?? "";
    if (!owner || !repo) {
      return { ok: false, error: "Integration config is missing owner/repo." };
    }

    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "agentvault-poc",
      "X-GitHub-Api-Version": "2022-11-28",
    };

    const contentsUrl = `${GH_API}/repos/${owner}/${repo}/contents/${encodeURIComponent(path)}`;

    try {
      if (ctx.action === "read_file") {
        const res = await fetch(`${contentsUrl}?ref=${encodeURIComponent(branch)}`, { headers });
        if (!res.ok) return { ok: false, error: `GitHub ${res.status}: ${await res.text()}` };
        const json = (await res.json()) as { content?: string; encoding?: string };
        const content =
          json.content && json.encoding === "base64"
            ? Buffer.from(json.content, "base64").toString("utf8")
            : "";
        return { ok: true, data: { resource: path, content } };
      }

      if (ctx.action === "edit_file" || ctx.action === "push_commit") {
        const newContent = String(ctx.payload?.content ?? "");
        const message =
          String(ctx.payload?.message ?? "") ||
          `AgentVault: update ${path}`;

        // Need the current blob SHA to update an existing file.
        let sha: string | undefined;
        const existing = await fetch(`${contentsUrl}?ref=${encodeURIComponent(branch)}`, {
          headers,
        });
        if (existing.ok) {
          const j = (await existing.json()) as { sha?: string };
          sha = j.sha;
        }

        const res = await fetch(contentsUrl, {
          method: "PUT",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            message,
            content: Buffer.from(newContent, "utf8").toString("base64"),
            branch,
            ...(sha ? { sha } : {}),
          }),
        });
        if (!res.ok) return { ok: false, error: `GitHub ${res.status}: ${await res.text()}` };
        const j = (await res.json()) as { commit?: { sha?: string } };
        return { ok: true, data: { resource: path, commit: j.commit?.sha, status: "committed" } };
      }

      return { ok: false, error: `GitHub executor does not support action "${ctx.action}".` };
    } catch (err) {
      return { ok: false, error: `GitHub request failed: ${(err as Error).message}` };
    }
  },
};
