import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer } from "./mcp.mjs";

export async function createApp() {
  const widgetHtml = await readFile(new URL("../dist/exhibition-room.html", import.meta.url), "utf8");
  // shortcut: sessions are process-local for this playtest. Use a shared store for multi-instance hosting.
  const sessions = new Map();
  const app = createMcpExpressApp();

  app.all("/mcp", async (req, res) => {
    const origin = req.get("origin");
    if (origin && origin !== "https://chatgpt.com" && origin !== "https://chat.openai.com") {
      res.status(403).end();
      return;
    }
    if (req.method !== "POST") {
      res.set("Allow", "POST").status(405).end();
      return;
    }
    const server = createMcpServer(sessions, widgetHtml);
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    res.once("close", () => void server.close());
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  return app;
}

export async function listenMcp(port) {
  const app = await createApp();
  const listener = app.listen(port, "127.0.0.1");
  await once(listener, "listening");
  console.log(`casefile-ai MCP at http://127.0.0.1:${listener.address().port}/mcp`);
  return listener;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await listenMcp(Number(process.env.CASEFILE_PORT ?? 8787));
}
