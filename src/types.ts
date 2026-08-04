export type ExtensionClient = {
  id: string;
  connectedAt: number;
  version?: string;
};

export type WebMcpToolManifest = {
  id: string;
  name: string;
  title?: string;
  description?: string;
  source: "imperative" | "declarative";
  inputSchema: Record<string, unknown>;
  dangerous?: boolean;
  requiresUserGesture?: boolean;
  origin: string;
  tabId: number;
};

export type WebMcpTab = {
  tabId: number;
  url: string;
  title: string;
  origin: string;
  active: boolean;
  installed: boolean;
  tools: WebMcpToolManifest[];
  lastSeenAt: number;
  /** Incremented by the extension every time this tab navigates. Part of the discovery/call binding below. */
  navigationEpoch: number;
  /** Hash of the tab's current tool manifest, computed by the extension. Part of the discovery/call binding below. */
  manifestHash: string;
};

/**
 * What a `webmcp_discover_tools` result binds a subsequent `webmcp_call_tool` /
 * `webmcp_request_submit_approval` / `webmcp_submit_tool` call to. The extension re-checks
 * all three components against the tab's *live* state right before executing anything, and
 * rejects with STALE_DISCOVERY if the tab navigated, the origin changed, or the tool
 * manifest mutated (e.g. a SPA swapped the form) since discovery - see design review notes
 * on tab-scoped lifetime vs. treating a page tool as a stable MCP capability.
 */
export type DiscoveryToken = {
  origin: string;
  navigationEpoch: number;
  manifestHash: string;
};
