import { loadConfig } from "./config.ts";
import { handleRequest } from "./proxy.ts";
import { Logger } from "./logger.ts";

const config = await loadConfig();
const logger = config.log ? new Logger(config.logDir) : undefined;

const server = Bun.serve({
  port: config.port,
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    console.log(`[proxy] ${req.method} ${url.pathname}`);
    return handleRequest(req, config, logger);
  },
  error(err: Error): Response {
    console.error("[proxy] unhandled server error:", err);
    return new Response(
      JSON.stringify({ error: { message: String(err), type: "proxy_error" } }),
      { status: 500, headers: { "content-type": "application/json" } }
    );
  },
});

console.log(`Proxy listening on http://localhost:${server.port}`);
console.log(`Forwarding to: ${config.target}`);
if (Object.keys(config.mappings).length > 0) {
  console.log("Model mappings:");
  for (const [alias, real] of Object.entries(config.mappings)) {
    console.log(`  ${alias} -> ${real}`);
  }
} else {
  console.log("Model mappings: (none — all models passed through as-is)");
}
if (logger) {
  console.log(`Logging enabled → ${config.logDir}/requests.log & responses.log`);
}
