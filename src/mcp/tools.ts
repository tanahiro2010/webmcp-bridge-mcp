import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { BridgeWsServer } from "../bridge/ws-server.js";
import type { TabRegistry } from "../registry/tabs.js";
import {
  discoverToolsResultSchema,
  tabsListResultSchema,
  toolCallResultSchema,
} from "../bridge/protocol.js";

function jsonResult(payload: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function errorResult(message: string): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true };
}

// Real-browser testing found that a declarative (annotated-form) tool without
// `toolautosubmit` is a *manual-confirmation* tool: per spec, the browser focuses the
// submit button and waits for an actual human to click it before execute() resolves at
// all - at least one native browser implementation blocks executeTool() the whole time
// rather than returning a "pending" status immediately the way our own polyfill does.
// Calling such a tool with nobody there to click will hang until this timeout. 10s was
// too tight even for ordinary (non-manual) calls, so the default is a bit more generous;
// callers can raise `timeoutMs` further for tools they know are manual (check
// `requiresUserGesture` from webmcp_discover_tools first).
const DEFAULT_TOOL_CALL_TIMEOUT_MS = 30_000;

export function registerTools(server: McpServer, wsServer: BridgeWsServer, registry: TabRegistry): void {
  server.registerTool(
    "webmcp_get_status",
    {
      title: "WebMCP bridge status",
      description: "Returns whether the Chrome extension is connected, and a summary of known tabs.",
    },
    async () => {
      const client = wsServer.getClientInfo();
      return jsonResult({
        extensionConnected: wsServer.isConnected(),
        connectedAt: client?.connectedAt,
        extensionVersion: client?.version,
        tabsCount: registry.list().length,
        activeTabId: registry.getActiveTabId(),
        wsListenError: wsServer.getListenError() ?? undefined,
      });
    },
  );

  server.registerTool(
    "webmcp_list_tabs",
    {
      title: "List WebMCP-capable tabs",
      description: "Returns the list of tabs the Chrome extension knows have WebMCP tools available.",
    },
    async () => {
      if (!wsServer.isConnected()) {
        return errorResult("Extension not connected: open Chrome with the WebMCP Bridge extension loaded.");
      }
      try {
        const raw = await wsServer.sendRequest("tabs/list");
        const parsed = tabsListResultSchema.safeParse(raw);
        if (!parsed.success) {
          return errorResult("Extension returned an unexpected tabs/list response.");
        }
        return jsonResult(parsed.data);
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "webmcp_discover_tools",
    {
      title: "Discover WebMCP tools on a tab",
      description:
        "Detects WebMCP tools on the given tab (or the active tab). Returns a cached result unless forceRefresh is set.",
      inputSchema: {
        tabId: z.number().int().optional().describe("Chrome tab id. Defaults to the active tab of the focused window."),
        forceRefresh: z
          .boolean()
          .optional()
          .describe("If true, re-scan the page instead of returning a cached manifest."),
      },
    },
    async ({ tabId, forceRefresh }) => {
      if (!wsServer.isConnected()) {
        return errorResult("Extension not connected: open Chrome with the WebMCP Bridge extension loaded.");
      }

      const resolvedTabId = tabId ?? registry.getActive()?.tabId;
      if (resolvedTabId === undefined) {
        return errorResult("No tabId given and no active tab is known yet.");
      }

      if (!forceRefresh) {
        const cached = registry.get(resolvedTabId);
        if (cached) {
          return jsonResult({ tabId: cached.tabId, tools: cached.tools });
        }
      }

      try {
        const raw = await wsServer.sendRequest("tab/discover_tools", { tabId: resolvedTabId });
        const parsed = discoverToolsResultSchema.safeParse(raw);
        if (!parsed.success) {
          return errorResult("Extension returned an unexpected tab/discover_tools response.");
        }
        registry.upsertTab({ tabId: parsed.data.tabId, tools: parsed.data.tools });
        return jsonResult(parsed.data);
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "webmcp_call_tool",
    {
      title: "Call a WebMCP tool",
      description: "Executes a WebMCP tool on the given tab (or the active tab) with the given arguments.",
      inputSchema: {
        tabId: z.number().int().optional().describe("Chrome tab id. Defaults to the active tab of the focused window."),
        toolId: z.string().describe("The id of the WebMCP tool to call."),
        args: z.record(z.string(), z.unknown()).optional().describe("Arguments to pass to the tool."),
        timeoutMs: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            `How long to wait for the tool call to finish (default ${DEFAULT_TOOL_CALL_TIMEOUT_MS}ms). Increase this for ` +
              "declarative (form-based) tools on browsers with native WebMCP support, which can be much slower than " +
              "imperative tools - especially if the tab isn't visibly focused.",
          ),
      },
    },
    async ({ tabId, toolId, args, timeoutMs }) => {
      if (!wsServer.isConnected()) {
        return jsonResult({ ok: false, error: "Extension not connected: open Chrome with the WebMCP Bridge extension loaded." });
      }

      const resolvedTabId = tabId ?? registry.getActive()?.tabId;
      if (resolvedTabId === undefined) {
        return jsonResult({ ok: false, error: "No tabId given and no active tab is known yet." });
      }

      try {
        const raw = await wsServer.sendRequest(
          "tool/call",
          { tabId: resolvedTabId, toolId, args },
          timeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS,
        );
        const parsed = toolCallResultSchema.safeParse(raw);
        if (!parsed.success) {
          return jsonResult({ ok: false, error: "Extension returned an unexpected tool/call response." });
        }
        return jsonResult(parsed.data);
      } catch (err) {
        return jsonResult({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    },
  );

  server.registerTool(
    "webmcp_ping",
    {
      title: "Ping the Chrome extension",
      description: "Health check for the MCP server -> WebSocket -> extension path, independent of any page/tab state.",
    },
    async () => {
      if (!wsServer.isConnected()) {
        return jsonResult({ ok: false, error: "Extension not connected." });
      }
      const startedAt = Date.now();
      try {
        await wsServer.sendRequest("ping", {}, 3_000);
        return jsonResult({ ok: true, latencyMs: Date.now() - startedAt });
      } catch (err) {
        return jsonResult({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    },
  );
}
