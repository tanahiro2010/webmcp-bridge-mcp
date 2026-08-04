import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PROJECT_ROOT = new URL("..", import.meta.url).pathname;

// client.callTool()'s return type is a broad union (it also covers task-based tool
// execution results with no `content`), which none of our tools use - `any` here keeps
// the test bodies readable instead of narrowing that SDK union everywhere.
function textOf(result: any): any {
  const item = result?.content?.[0];
  return item && item.type === "text" && item.text ? JSON.parse(item.text) : undefined;
}

const FIXED_MANIFEST_HASH = "fixed-test-hash";

/**
 * Stands in for a real Chrome extension's background.ts: speaks the exact same
 * BridgeRequest/BridgeResponse/BridgeEvent wire protocol over a real WebSocket
 * connection to the real, spawned MCP server. This is what lets these tests exercise
 * the full bridge/registry/router logic without a real browser - the "Agent" side
 * (an MCP client) is likewise real (@modelcontextprotocol/sdk's Client), just scripted
 * instead of driven by an LLM.
 *
 * navigationEpoch/manifestHash are kept simple and controllable here (rather than a real
 * hash of the tool list) so tests can deliberately simulate navigation/mutation and assert
 * that the MCP server's STALE_DISCOVERY / approval lifecycle checks actually reject stale
 * calls - the point of this bridge, per design review, is that a page tool must NOT behave
 * like a stable capability across navigations.
 */
class FakeExtension {
  private ws: WebSocket | null = null;
  readonly tabId = 1;
  navigationEpoch = 0;
  manifestHash = FIXED_MANIFEST_HASH;
  private approvals = new Map<string, { toolId: string; reviewState: Record<string, unknown> }>();

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket("ws://127.0.0.1:58787");
      this.ws = ws;
      ws.onopen = () => {
        this.send({ kind: "event", event: "extension/hello", payload: { version: "0.1.0-test" } });
        resolve();
      };
      ws.onmessage = (event) => void this.handleMessage(String(event.data));
      ws.onerror = () => reject(new Error("fake extension socket error"));
    });
  }

  private send(obj: unknown): void {
    this.ws?.send(JSON.stringify(obj));
  }

  private matchesLiveState(token: { origin?: string; navigationEpoch?: number; manifestHash?: string } | undefined): string | null {
    if (!token) return "missing discoveryToken";
    if (token.origin !== "https://example.com") return "origin mismatch";
    if (token.navigationEpoch !== this.navigationEpoch) return "navigationEpoch mismatch";
    if (token.manifestHash !== this.manifestHash) return "manifestHash mismatch";
    return null;
  }

  private async handleMessage(raw: string): Promise<void> {
    const msg = JSON.parse(raw);
    if (msg.kind !== "request") return;

    switch (msg.method) {
      case "ping":
        this.send({ kind: "response", id: msg.id, ok: true, result: { ok: true } });
        return;

      case "tabs/list":
        this.send({
          kind: "response",
          id: msg.id,
          ok: true,
          result: {
            tabs: [
              {
                tabId: this.tabId,
                title: "Fake Tab",
                url: "https://example.com/fake",
                origin: "https://example.com",
                active: true,
                installed: true,
                toolsCount: 2,
                lastSeenAt: Date.now(),
              },
            ],
          },
        });
        return;

      case "tab/discover_tools":
        this.send({
          kind: "response",
          id: msg.id,
          ok: true,
          result: {
            tabId: msg.params.tabId,
            origin: "https://example.com",
            navigationEpoch: this.navigationEpoch,
            manifestHash: this.manifestHash,
            tools: this.toolManifests(msg.params.tabId),
          },
        });
        return;

      case "tool/call": {
        const { toolId, args, discoveryToken } = msg.params;
        const mismatch = this.matchesLiveState(discoveryToken);
        if (mismatch) {
          this.send({ kind: "response", id: msg.id, ok: false, error: { code: "STALE_DISCOVERY", message: mismatch } });
          return;
        }
        if (toolId === "reserve_hotel") {
          this.send({ kind: "response", id: msg.id, ok: true, result: { ok: true, result: { ok: true, args } } });
        } else if (toolId === "search_hotels") {
          // Simulates a slower page-side call to exercise concurrency (no head-of-line blocking).
          await new Promise((r) => setTimeout(r, 200));
          this.send({ kind: "response", id: msg.id, ok: true, result: { ok: true, result: { ok: true, city: args?.city } } });
        } else if (toolId === "book_venue") {
          this.send({
            kind: "response",
            id: msg.id,
            ok: true,
            result: { ok: true, result: { pending: true, message: "awaiting human confirmation" } },
          });
        } else {
          this.send({ kind: "response", id: msg.id, ok: true, result: { ok: false, error: `unknown tool: ${toolId}` } });
        }
        return;
      }

      case "tool/request_submit_approval": {
        const { toolId, args, discoveryToken } = msg.params;
        const mismatch = this.matchesLiveState(discoveryToken);
        if (mismatch) {
          this.send({ kind: "response", id: msg.id, ok: false, error: { code: "STALE_DISCOVERY", message: mismatch } });
          return;
        }
        const token = `approval-${msg.id}`;
        const reviewState = { ...(args ?? {}) };
        this.approvals.set(token, { toolId, reviewState });
        this.send({
          kind: "response",
          id: msg.id,
          ok: true,
          result: { approvalToken: token, expiresAt: Date.now() + 20_000, reviewState },
        });
        return;
      }

      case "tool/submit": {
        const { toolId, approvalToken } = msg.params;
        const approval = this.approvals.get(approvalToken);
        this.approvals.delete(approvalToken); // single-use, same as the real extension
        if (!approval || approval.toolId !== toolId) {
          this.send({ kind: "response", id: msg.id, ok: true, result: { ok: false, error: "Unknown or already-consumed approval token." } });
          return;
        }
        this.send({ kind: "response", id: msg.id, ok: true, result: { ok: true, result: { ok: true, ...approval.reviewState } } });
        return;
      }

      default:
        this.send({ kind: "response", id: msg.id, ok: false, error: { code: "UNKNOWN_METHOD", message: msg.method } });
    }
  }

  private toolManifests(tabId: number) {
    return [
      {
        id: "reserve_hotel",
        name: "reserve_hotel",
        description: "Reserve a hotel",
        source: "imperative",
        inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        origin: "https://example.com",
        tabId,
      },
      {
        id: "search_hotels",
        name: "search_hotels",
        description: "Search hotels",
        source: "declarative",
        inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        origin: "https://example.com",
        tabId,
      },
      {
        id: "book_venue",
        name: "book_venue",
        description: "Book a venue (manual confirmation required)",
        source: "declarative",
        requiresUserGesture: true,
        inputSchema: { type: "object", properties: { venue: { type: "string" } }, required: ["venue"] },
        origin: "https://example.com",
        tabId,
      },
    ];
  }

  announceActive(): void {
    this.send({
      kind: "event",
      event: "tab/active_changed",
      payload: { tabId: this.tabId, url: "https://example.com/fake", title: "Fake Tab", origin: "https://example.com" },
    });
  }

  announceDetected(): void {
    this.send({
      kind: "event",
      event: "tab/webmcp_detected",
      payload: {
        tabId: this.tabId,
        url: "https://example.com/fake",
        title: "Fake Tab",
        origin: "https://example.com",
        active: true,
        installed: false,
        tools: this.toolManifests(this.tabId),
        navigationEpoch: this.navigationEpoch,
        manifestHash: this.manifestHash,
      },
    });
  }

  /** Simulates a real navigation: bumps navigationEpoch, as background.ts does on chrome.tabs.onUpdated. */
  navigate(): void {
    this.navigationEpoch += 1;
  }

  /** Simulates a SPA mutating its tool/form definitions without a full navigation. */
  mutateManifest(): void {
    this.manifestHash = `${this.manifestHash}-mutated`;
  }

  disconnect(): void {
    this.ws?.close();
  }
}

describe("webmcp-bridge-mcp <-> fake extension", () => {
  let client: Client;
  let ext: FakeExtension;

  beforeAll(async () => {
    const transport = new StdioClientTransport({ command: "bun", args: ["run", "src/index.ts"], cwd: PROJECT_ROOT });
    client = new Client({ name: "bridge-test", version: "0.0.1" });
    await client.connect(transport);
  });

  afterAll(async () => {
    await client.close();
  });

  test("reports disconnected before the extension connects", async () => {
    const status = textOf(await client.callTool({ name: "webmcp_get_status", arguments: {} }));
    expect(status.extensionConnected).toBe(false);

    const ping = textOf(await client.callTool({ name: "webmcp_ping", arguments: {} }));
    expect(ping.ok).toBe(false);
  });

  test("connects and reports status once the extension says hello", async () => {
    ext = new FakeExtension();
    await ext.connect();
    ext.announceActive();
    ext.announceDetected();
    await new Promise((r) => setTimeout(r, 200));

    const status = textOf(await client.callTool({ name: "webmcp_get_status", arguments: {} }));
    expect(status.extensionConnected).toBe(true);
    expect(status.tabsCount).toBe(1);
    expect(status.activeTabId).toBe(1);
    expect(status.extensionVersion).toBe("0.1.0-test");
  });

  test("webmcp_ping measures a real round trip", async () => {
    const ping = textOf(await client.callTool({ name: "webmcp_ping", arguments: {} }));
    expect(ping.ok).toBe(true);
    expect(typeof ping.latencyMs).toBe("number");
  });

  test("webmcp_list_tabs does a live round-trip to the extension", async () => {
    const tabsList = textOf(await client.callTool({ name: "webmcp_list_tabs", arguments: {} }));
    expect(tabsList.tabs).toHaveLength(1);
    expect(tabsList.tabs[0].tabId).toBe(1);
  });

  test("webmcp_discover_tools defaults to cache, forceRefresh does a live round trip, and returns a discoveryToken", async () => {
    const cached = textOf(await client.callTool({ name: "webmcp_discover_tools", arguments: {} }));
    expect(cached.tools).toHaveLength(3);
    expect(cached.discoveryToken).toEqual({ origin: "https://example.com", navigationEpoch: 0, manifestHash: FIXED_MANIFEST_HASH });

    const fresh = textOf(await client.callTool({ name: "webmcp_discover_tools", arguments: { forceRefresh: true } }));
    expect(fresh.tools).toHaveLength(3);
    expect(fresh.discoveryToken).toEqual(cached.discoveryToken);
  });

  test("concurrent webmcp_call_tool calls resolve independently (no head-of-line blocking)", async () => {
    const discovery = textOf(await client.callTool({ name: "webmcp_discover_tools", arguments: { forceRefresh: true } }));
    const discoveryToken = discovery.discoveryToken;

    const startedAt = Date.now();
    const [reserve, search, unknown] = await Promise.all([
      client
        .callTool({ name: "webmcp_call_tool", arguments: { toolId: "reserve_hotel", args: { city: "Osaka" }, discoveryToken } })
        .then(textOf),
      client
        .callTool({ name: "webmcp_call_tool", arguments: { toolId: "search_hotels", args: { city: "Osaka" }, discoveryToken } })
        .then(textOf),
      client.callTool({ name: "webmcp_call_tool", arguments: { toolId: "no_such_tool", discoveryToken } }).then(textOf),
    ]);
    const elapsed = Date.now() - startedAt;

    expect(reserve.ok).toBe(true);
    expect(reserve.result.args.city).toBe("Osaka");
    expect(search.ok).toBe(true);
    expect(search.result.city).toBe("Osaka");
    expect(unknown.ok).toBe(false);
    expect(elapsed).toBeLessThan(600); // the 200ms slow call must not have serialized the others
  });

  test("webmcp_call_tool rejects a stale discoveryToken after navigation, and succeeds again after re-discovery", async () => {
    const stale = textOf(await client.callTool({ name: "webmcp_discover_tools", arguments: { forceRefresh: true } }));

    ext.navigate(); // simulates the tab navigating to a new page since discovery

    const rejected = textOf(
      await client.callTool({
        name: "webmcp_call_tool",
        arguments: { toolId: "reserve_hotel", args: { city: "Osaka" }, discoveryToken: stale.discoveryToken },
      }),
    );
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain("STALE_DISCOVERY");

    const fresh = textOf(await client.callTool({ name: "webmcp_discover_tools", arguments: { forceRefresh: true } }));
    const accepted = textOf(
      await client.callTool({
        name: "webmcp_call_tool",
        arguments: { toolId: "reserve_hotel", args: { city: "Osaka" }, discoveryToken: fresh.discoveryToken },
      }),
    );
    expect(accepted.ok).toBe(true);
  });

  test("webmcp_call_tool rejects a discoveryToken whose manifest was mutated (SPA swapped a form) without a navigation", async () => {
    const discovery = textOf(await client.callTool({ name: "webmcp_discover_tools", arguments: { forceRefresh: true } }));

    ext.mutateManifest(); // no navigate() - simulates a SPA changing tools in place

    const rejected = textOf(
      await client.callTool({
        name: "webmcp_call_tool",
        arguments: { toolId: "reserve_hotel", args: { city: "Osaka" }, discoveryToken: discovery.discoveryToken },
      }),
    );
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain("STALE_DISCOVERY");
  });

  test("high-risk submit approval flow: request approval, then redeem it to submit", async () => {
    const discovery = textOf(await client.callTool({ name: "webmcp_discover_tools", arguments: { forceRefresh: true } }));

    const pending = textOf(
      await client.callTool({
        name: "webmcp_call_tool",
        arguments: { toolId: "book_venue", args: { venue: "Grand Hall" }, discoveryToken: discovery.discoveryToken },
      }),
    );
    expect(pending.ok).toBe(true);
    expect(pending.result.pending).toBe(true);

    const approval = textOf(
      await client.callTool({
        name: "webmcp_request_submit_approval",
        arguments: { toolId: "book_venue", args: { venue: "Grand Hall" }, discoveryToken: discovery.discoveryToken },
      }),
    );
    expect(approval.ok).toBe(true);
    expect(typeof approval.approvalToken).toBe("string");
    expect(approval.reviewState).toEqual({ venue: "Grand Hall" });

    const submitted = textOf(
      await client.callTool({ name: "webmcp_submit_tool", arguments: { toolId: "book_venue", approvalToken: approval.approvalToken } }),
    );
    expect(submitted.ok).toBe(true);
    expect(submitted.result.venue).toBe("Grand Hall");
  });

  test("an approval token can only be redeemed once", async () => {
    const discovery = textOf(await client.callTool({ name: "webmcp_discover_tools", arguments: { forceRefresh: true } }));
    const approval = textOf(
      await client.callTool({
        name: "webmcp_request_submit_approval",
        arguments: { toolId: "book_venue", args: { venue: "Second Hall" }, discoveryToken: discovery.discoveryToken },
      }),
    );

    const first = textOf(
      await client.callTool({ name: "webmcp_submit_tool", arguments: { toolId: "book_venue", approvalToken: approval.approvalToken } }),
    );
    expect(first.ok).toBe(true);

    const second = textOf(
      await client.callTool({ name: "webmcp_submit_tool", arguments: { toolId: "book_venue", approvalToken: approval.approvalToken } }),
    );
    expect(second.ok).toBe(false);
    expect(second.error).toContain("Unknown or already-consumed approval token");
  });

  test("disconnecting the extension clears the registry and fails fast", async () => {
    const discovery = textOf(await client.callTool({ name: "webmcp_discover_tools", arguments: { forceRefresh: true } }));
    ext.disconnect();
    await new Promise((r) => setTimeout(r, 300));

    const status = textOf(await client.callTool({ name: "webmcp_get_status", arguments: {} }));
    expect(status.extensionConnected).toBe(false);
    expect(status.tabsCount).toBe(0);

    const afterDisconnect = textOf(
      await client.callTool({
        name: "webmcp_call_tool",
        arguments: { toolId: "reserve_hotel", tabId: 1, discoveryToken: discovery.discoveryToken },
      }),
    );
    expect(afterDisconnect.ok).toBe(false);
    expect(typeof afterDisconnect.error).toBe("string");
  });
});
