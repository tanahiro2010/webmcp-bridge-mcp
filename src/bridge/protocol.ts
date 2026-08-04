import { z } from "zod";

export const BRIDGE_REQUEST_METHODS = [
  "tabs/list",
  "tab/discover_tools",
  "tool/call",
  "tool/request_submit_approval",
  "tool/submit",
  "ping",
] as const;
export type BridgeRequestMethod = (typeof BRIDGE_REQUEST_METHODS)[number];

export const BRIDGE_EVENT_NAMES = [
  "extension/hello",
  "tab/active_changed",
  "tab/webmcp_detected",
  "tab/webmcp_installed",
  "tab/webmcp_removed",
] as const;
export type BridgeEventName = (typeof BRIDGE_EVENT_NAMES)[number];

export type BridgeRequest = {
  kind: "request";
  id: string;
  method: BridgeRequestMethod;
  params?: unknown;
};

export type BridgeResponse = {
  kind: "response";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: {
    code: string;
    message: string;
  };
};

export type BridgeEvent = {
  kind: "event";
  event: BridgeEventName;
  payload?: unknown;
};

export type BridgeInboundFrame = BridgeResponse | BridgeEvent;

const bridgeResponseSchema = z.object({
  kind: z.literal("response"),
  id: z.string(),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.string(),
      message: z.string(),
    })
    .optional(),
});

const bridgeEventSchema = z.object({
  kind: z.literal("event"),
  event: z.enum(BRIDGE_EVENT_NAMES),
  payload: z.unknown().optional(),
});

const bridgeInboundFrameSchema = z.union([bridgeResponseSchema, bridgeEventSchema]);

export function parseInboundFrame(raw: unknown): BridgeInboundFrame | null {
  const parsed = bridgeInboundFrameSchema.safeParse(raw);
  if (!parsed.success) {
    return null;
  }
  return parsed.data;
}

export const webMcpToolManifestSchema = z.object({
  id: z.string(),
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  source: z.enum(["imperative", "declarative"]),
  inputSchema: z.record(z.string(), z.unknown()),
  dangerous: z.boolean().optional(),
  requiresUserGesture: z.boolean().optional(),
  origin: z.string(),
  tabId: z.number().int(),
});

export const webMcpTabEventPayloadSchema = z.object({
  tabId: z.number().int(),
  url: z.string(),
  title: z.string(),
  origin: z.string(),
  active: z.boolean(),
  installed: z.boolean(),
  tools: z.array(webMcpToolManifestSchema),
  navigationEpoch: z.number().int(),
  manifestHash: z.string(),
});

export const discoveryTokenSchema = z.object({
  origin: z.string(),
  navigationEpoch: z.number().int(),
  manifestHash: z.string(),
});

export const tabActiveChangedPayloadSchema = z.object({
  tabId: z.number().int(),
  url: z.string().optional(),
  title: z.string().optional(),
  origin: z.string().optional(),
});

export const tabRemovedPayloadSchema = z.object({
  tabId: z.number().int(),
});

export const extensionHelloPayloadSchema = z.object({
  version: z.string().optional(),
});

export const discoverToolsResultSchema = z.object({
  tabId: z.number().int(),
  origin: z.string(),
  navigationEpoch: z.number().int(),
  manifestHash: z.string(),
  tools: z.array(webMcpToolManifestSchema),
});

export const toolCallResultSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
});

export const submitApprovalResultSchema = z.object({
  approvalToken: z.string(),
  expiresAt: z.number(),
  reviewState: z.record(z.string(), z.unknown()).optional(),
});

export const tabsListResultSchema = z.object({
  tabs: z.array(
    z.object({
      tabId: z.number().int(),
      title: z.string(),
      url: z.string(),
      origin: z.string(),
      active: z.boolean(),
      installed: z.boolean(),
      toolsCount: z.number().int(),
      lastSeenAt: z.number(),
    }),
  ),
});

export const pingResultSchema = z.object({
  ok: z.boolean(),
});
