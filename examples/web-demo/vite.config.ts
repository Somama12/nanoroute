import { type ModelAdapter, anthropic, createHandler, openaiCompatible, toNodeHandler } from "nanoroute-ai/server";
import { type Plugin, defineConfig, loadEnv } from "vite";

/**
 * Picks the cloud model from environment variables (see .env.example).
 * With no keys set, a mock model is used so the demo runs offline.
 */
function pickModel(env: Record<string, string>): ModelAdapter {
  const model = env.NANOROUTE_MODEL;
  if (env.OPENAI_API_KEY && model) {
    return openaiCompatible({ apiKey: env.OPENAI_API_KEY, model, baseURL: env.OPENAI_BASE_URL || undefined });
  }
  if (env.ANTHROPIC_API_KEY && model) {
    return anthropic({ apiKey: env.ANTHROPIC_API_KEY, model });
  }
  return mockModel();
}

function mockModel(): ModelAdapter {
  const reply = (user: string, json?: unknown): string => {
    if (json && typeof json === "object" && "properties" in json) {
      const props = (json as { properties: Record<string, { type?: string }> }).properties;
      const sample = { string: "(mock value)", number: 0, integer: 0, boolean: false } as Record<string, unknown>;
      return JSON.stringify(
        Object.fromEntries(Object.entries(props).map(([k, s]) => [k, sample[s.type ?? ""] ?? null])),
      );
    }
    const labels = /Allowed labels:\n((?:- .+\n?)+)/.exec(user)?.[1];
    if (labels) return labels.split("\n")[0]!.replace(/^- /, "");
    const text = user.split("Text:\n").pop() ?? user;
    return `[mock cloud model] ${text.slice(0, 120)}${text.length > 120 ? "…" : ""}`;
  };
  return {
    id: "mock",
    complete: async ({ user, json }) => reply(user, json),
    async *stream({ user }) {
      for (const word of reply(user).split(/(\s+)/)) {
        await new Promise((r) => setTimeout(r, 25));
        yield word;
      }
    },
  };
}

function nanorouteApi(env: Record<string, string>): Plugin {
  const model = pickModel(env);
  const handler = toNodeHandler(
    createHandler({ model, tasks: ["summarize", "rewrite", "extract", "classify", "prompt"] }),
  );
  return {
    name: "nanoroute-api",
    configureServer(server) {
      server.config.logger.info(`  nanoroute cloud model: ${model.id}`);
      server.middlewares.use("/api/ai", (req, res) => void handler(req, res));
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [nanorouteApi(loadEnv(mode, process.cwd(), ""))],
}));
