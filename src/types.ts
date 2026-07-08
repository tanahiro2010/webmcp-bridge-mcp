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
};
