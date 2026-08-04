import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { BridgeWsServer } from "../bridge/ws-server.js";
import type { TabRegistry } from "../registry/tabs.js";
import {
  discoverToolsResultSchema,
  tabsListResultSchema,
  toolCallResultSchema,
  submitApprovalResultSchema,
} from "../bridge/protocol.js";

// Shared by webmcp_call_tool / webmcp_request_submit_approval / webmcp_submit_tool: the
// exact {origin, navigationEpoch, manifestHash} triple a preceding webmcp_discover_tools
// call returned. The extension re-verifies all three against the tab's live state right
// before it does anything, and rejects with STALE_DISCOVERY if the tab navigated, the
// origin changed, or the tool manifest mutated since discovery (e.g. a SPA swapped the
// form). This turns "call a tool" from an implicit trust-the-cache operation into an
// explicit, checked binding - a page tool is not a stable capability across navigations.
const discoveryTokenInputSchema = z
  .object({
    origin: z.string().describe("The `origin` field from the webmcp_discover_tools result."),
    navigationEpoch: z.number().int().describe("The `navigationEpoch` field from the webmcp_discover_tools result."),
    manifestHash: z.string().describe("The `manifestHash` field from the webmcp_discover_tools result."),
  })
  .describe(
    "The discovery binding from a preceding webmcp_discover_tools call on this tab. Execution is rejected if the tab's " +
      "live origin/navigationEpoch/manifestHash no longer match this - re-run webmcp_discover_tools and retry if so.",
  );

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
          return jsonResult({
            tabId: cached.tabId,
            origin: cached.origin,
            navigationEpoch: cached.navigationEpoch,
            manifestHash: cached.manifestHash,
            tools: cached.tools,
            discoveryToken: { origin: cached.origin, navigationEpoch: cached.navigationEpoch, manifestHash: cached.manifestHash },
          });
        }
      }

      try {
        const raw = await wsServer.sendRequest("tab/discover_tools", { tabId: resolvedTabId });
        const parsed = discoverToolsResultSchema.safeParse(raw);
        if (!parsed.success) {
          return errorResult("Extension returned an unexpected tab/discover_tools response.");
        }
        registry.upsertTab({
          tabId: parsed.data.tabId,
          tools: parsed.data.tools,
          origin: parsed.data.origin,
          navigationEpoch: parsed.data.navigationEpoch,
          manifestHash: parsed.data.manifestHash,
        });
        return jsonResult({
          ...parsed.data,
          discoveryToken: {
            origin: parsed.data.origin,
            navigationEpoch: parsed.data.navigationEpoch,
            manifestHash: parsed.data.manifestHash,
          },
        });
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
        discoveryToken: discoveryTokenInputSchema,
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
    async ({ tabId, toolId, args, discoveryToken, timeoutMs }) => {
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
          { tabId: resolvedTabId, toolId, args, discoveryToken },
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

  // webmcp_submit_tool overrides the WebMCP spec's built-in safety mechanism (a declarative
  // form without toolautosubmit waits for an actual human click before it does anything), so
  // it is deliberately NOT a normal sibling of webmcp_call_tool. It is split into two steps:
  //
  //   1. webmcp_request_submit_approval - a distinct, clearly high-risk capability. The
  //      extension binds an opaque, short-lived, single-use approval token to the exact
  //      {tabId, toolId, origin, navigationEpoch, manifestHash, canonical args, and the
  //      form's actual current visible field values ("review state")} at request time.
  //   2. webmcp_submit_tool - redeems that token. The extension re-checks every one of those
  //      bound components against the tab's *live* state immediately before submitting, and
  //      refuses if anything drifted (navigation, mutated tool manifest, or the visible form
  //      contents no longer matching what was approved) or if the token expired/was already
  //      used. A Service Worker that was suspended and woke back up holds no approval state
  //      at all (it's in-memory only), so a resumed worker can never attach a stale approval
  //      to a new page state - it will simply report the token unknown.
  server.registerTool(
    "webmcp_request_submit_approval",
    {
      title: "[HIGH RISK] Request approval to submit a pending declarative WebMCP tool",
      description:
        "Requests a short-lived, single-use approval token to submit a declarative (form-based) WebMCP tool that came back " +
        "pending from webmcp_call_tool (no toolautosubmit - per the WebMCP spec, such a form normally waits for an actual " +
        "human to click its submit button). This is the first of two explicit steps required to bypass that human-confirmation " +
        "step; only request approval once you (the agent) have actually decided to go ahead. The returned reviewState reflects " +
        "the form's real current field values - inspect it before calling webmcp_submit_tool. The approval token is bound to " +
        "this exact tab/origin/navigationEpoch/manifestHash/args/reviewState, expires quickly, and is rejected at submit time " +
        "if any of that drifted (navigation, a SPA replacing the form, or the visible field values changing).",
      inputSchema: {
        tabId: z.number().int().optional().describe("Chrome tab id. Defaults to the active tab of the focused window."),
        toolId: z.string().describe("The id of the declarative WebMCP tool (form toolname) to submit."),
        args: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("The same canonical arguments previously passed to webmcp_call_tool for this tool."),
        discoveryToken: discoveryTokenInputSchema,
      },
    },
    async ({ tabId, toolId, args, discoveryToken }) => {
      if (!wsServer.isConnected()) {
        return jsonResult({ ok: false, error: "Extension not connected: open Chrome with the WebMCP Bridge extension loaded." });
      }

      const resolvedTabId = tabId ?? registry.getActive()?.tabId;
      if (resolvedTabId === undefined) {
        return jsonResult({ ok: false, error: "No tabId given and no active tab is known yet." });
      }

      try {
        const raw = await wsServer.sendRequest("tool/request_submit_approval", {
          tabId: resolvedTabId,
          toolId,
          args,
          discoveryToken,
        });
        const parsed = submitApprovalResultSchema.safeParse(raw);
        if (!parsed.success) {
          return jsonResult({ ok: false, error: "Extension returned an unexpected tool/request_submit_approval response." });
        }
        return jsonResult({ ok: true, ...parsed.data });
      } catch (err) {
        return jsonResult({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    },
  );

  server.registerTool(
    "webmcp_submit_tool",
    {
      title: "[HIGH RISK] Submit a pending declarative WebMCP tool",
      description:
        "Redeems an approval token from webmcp_request_submit_approval to actually submit a pending declarative WebMCP tool, " +
        "removing the human-confirmation step the WebMCP spec normally requires. The extension re-verifies the approval " +
        "(not expired, not already used, tab/origin/navigationEpoch/manifestHash unchanged, and the form's visible field " +
        "values still match what was approved) immediately before submitting, and refuses otherwise - request a fresh " +
        "approval if it is rejected. Check webmcp_discover_tools' requiresUserGesture to see which tools need this flow " +
        "versus tools that submit immediately as part of webmcp_call_tool (toolautosubmit, or imperative tools).",
      inputSchema: {
        tabId: z.number().int().optional().describe("Chrome tab id. Defaults to the active tab of the focused window."),
        toolId: z.string().describe("The id of the declarative WebMCP tool (form toolname) to submit."),
        approvalToken: z.string().describe("The approvalToken returned by a preceding webmcp_request_submit_approval call."),
        timeoutMs: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(`How long to wait for the submission to resolve (default ${DEFAULT_TOOL_CALL_TIMEOUT_MS}ms).`),
      },
    },
    async ({ tabId, toolId, approvalToken, timeoutMs }) => {
      if (!wsServer.isConnected()) {
        return jsonResult({ ok: false, error: "Extension not connected: open Chrome with the WebMCP Bridge extension loaded." });
      }

      const resolvedTabId = tabId ?? registry.getActive()?.tabId;
      if (resolvedTabId === undefined) {
        return jsonResult({ ok: false, error: "No tabId given and no active tab is known yet." });
      }

      try {
        const raw = await wsServer.sendRequest(
          "tool/submit",
          { tabId: resolvedTabId, toolId, approvalToken },
          timeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS,
        );
        const parsed = toolCallResultSchema.safeParse(raw);
        if (!parsed.success) {
          return jsonResult({ ok: false, error: "Extension returned an unexpected tool/submit response." });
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
