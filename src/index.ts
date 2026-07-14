import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BridgeWsServer } from "./bridge/ws-server.js";
import {
  extensionHelloPayloadSchema,
  tabActiveChangedPayloadSchema,
  tabRemovedPayloadSchema,
  webMcpTabEventPayloadSchema,
} from "./bridge/protocol.js";
import { TabRegistry } from "./registry/tabs.js";
import { registerTools } from "./mcp/tools.js";

// NOT 8787: that's `wrangler dev`'s (Cloudflare Workers) default dev-server port too, and
// this project turned out to collide with it constantly for anyone also doing Workers
// development alongside it (see webmcp-bridge-mcp/README.md).
const WS_PORT = Number(process.env.WS_PORT) || 58787;

async function main(): Promise<void> {
  const registry = new TabRegistry();
  const wsServer = new BridgeWsServer(WS_PORT);

  wsServer.onEvent((event) => {
    switch (event.event) {
      case "extension/hello": {
        const parsed = extensionHelloPayloadSchema.safeParse(event.payload);
        if (!parsed.success) {
          console.error("[mcp] extension/hello payload invalid:", parsed.error.message);
        }
        break;
      }
      case "tab/active_changed": {
        const parsed = tabActiveChangedPayloadSchema.safeParse(event.payload);
        if (!parsed.success) {
          console.error("[mcp] tab/active_changed payload invalid:", parsed.error.message);
          return;
        }
        registry.upsertTab({
          tabId: parsed.data.tabId,
          url: parsed.data.url,
          title: parsed.data.title,
          origin: parsed.data.origin,
        });
        registry.setActive(parsed.data.tabId);
        break;
      }
      case "tab/webmcp_detected":
      case "tab/webmcp_installed": {
        const parsed = webMcpTabEventPayloadSchema.safeParse(event.payload);
        if (!parsed.success) {
          console.error(`[mcp] ${event.event} payload invalid:`, parsed.error.message);
          return;
        }
        registry.upsertTab(parsed.data);
        break;
      }
      case "tab/webmcp_removed": {
        const parsed = tabRemovedPayloadSchema.safeParse(event.payload);
        if (!parsed.success) {
          console.error("[mcp] tab/webmcp_removed payload invalid:", parsed.error.message);
          return;
        }
        registry.removeTab(parsed.data.tabId);
        break;
      }
    }
  });

  wsServer.onDisconnect(() => {
    registry.clear();
  });

  const server = new McpServer({ name: "webmcp-bridge", version: "0.1.0" }, { capabilities: { tools: {} } });
  registerTools(server, wsServer, registry);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[mcp] webmcp-bridge MCP server ready on stdio");

  const shutdown = (signal: string) => {
    console.error(`[mcp] received ${signal}, shutting down`);
    wsServer.close();
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[mcp] fatal error during startup:", err);
  process.exit(1);
});
