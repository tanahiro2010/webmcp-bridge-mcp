import { randomUUID } from "node:crypto";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { ExtensionClient } from "../types.js";
import {
  extensionHelloPayloadSchema,
  parseInboundFrame,
  type BridgeEvent,
  type BridgeRequest,
  type BridgeRequestMethod,
} from "./protocol.js";

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type EventHandler = (event: BridgeEvent) => void;
type DisconnectHandler = () => void;

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Owns the single WebSocket connection to the Chrome extension and exposes a
 * request/response API on top of the BridgeRequest/BridgeResponse/BridgeEvent
 * wire protocol. Never touches page/DOM concerns - that's the extension's job.
 */
export class BridgeWsServer {
  private readonly wss: WebSocketServer;
  private readonly port: number;
  private socket: WebSocket | null = null;
  private client: ExtensionClient | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private eventHandler: EventHandler | null = null;
  private disconnectHandler: DisconnectHandler | null = null;
  private listenError: string | null = null;

  constructor(port: number) {
    this.port = port;
    this.wss = new WebSocketServer({ host: "127.0.0.1", port });
    this.wss.on("connection", (socket) => this.handleConnection(socket));
    this.wss.on("error", (err: NodeJS.ErrnoException) => {
      // A failed bind (most commonly EADDRINUSE - some other local dev server, e.g. a
      // `wrangler dev` Cloudflare Workers server, also defaulting to this same port) used
      // to only ever get logged to stderr here. The extension would then just retry-loop
      // against a WS server that was never actually listening, forever, with nothing in any
      // MCP tool response hinting at why. Surface it through webmcp_get_status too so an
      // agent (or a human reading its output) can actually diagnose it.
      if (err.code === "EADDRINUSE") {
        this.listenError = `Port ${this.port} is already in use by another process. Set the WS_PORT environment variable to a free port and restart.`;
      } else {
        this.listenError = err.message;
      }
      console.error("[bridge] server error:", err, "-", this.listenError);
    });
    console.error(`[bridge] WebSocket server listening on ws://127.0.0.1:${port}`);
  }

  getListenError(): string | null {
    return this.listenError;
  }

  onEvent(handler: EventHandler): void {
    this.eventHandler = handler;
  }

  onDisconnect(handler: DisconnectHandler): void {
    this.disconnectHandler = handler;
  }

  isConnected(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.OPEN;
  }

  getClientInfo(): ExtensionClient | null {
    return this.client;
  }

  private handleConnection(socket: WebSocket): void {
    if (this.socket) {
      console.error("[bridge] new extension connection replacing the previous one");
      const previous = this.socket;
      previous.removeAllListeners();
      previous.close();
    }

    this.socket = socket;
    this.client = null; // populated once extension/hello arrives

    socket.on("message", (raw) => this.handleMessage(raw));
    socket.on("close", () => this.handleClose(socket));
    socket.on("error", (err) => console.error("[bridge] socket error:", err));
  }

  private handleMessage(raw: RawData): void {
    let json: unknown;
    try {
      json = JSON.parse(raw.toString());
    } catch (err) {
      console.error("[bridge] received malformed JSON from extension:", err);
      return;
    }

    const frame = parseInboundFrame(json);
    if (!frame) {
      console.error("[bridge] received frame with unexpected shape:", json);
      return;
    }

    if (frame.kind === "response") {
      console.error(`[bridge] <- response id=${frame.id} ok=${frame.ok}`);
      const pending = this.pending.get(frame.id);
      if (!pending) {
        console.error(`[bridge] response for unknown or already-settled request id=${frame.id}`);
        return;
      }
      this.pending.delete(frame.id);
      clearTimeout(pending.timer);
      if (frame.ok) {
        pending.resolve(frame.result);
      } else {
        const reason = frame.error ? `${frame.error.code}: ${frame.error.message}` : "REQUEST_FAILED";
        pending.reject(new Error(reason));
      }
      return;
    }

    console.error(`[bridge] <- event ${frame.event}`);
    if (frame.event === "extension/hello") {
      const parsed = extensionHelloPayloadSchema.safeParse(frame.payload);
      this.client = {
        id: randomUUID(),
        connectedAt: Date.now(),
        version: parsed.success ? parsed.data.version : undefined,
      };
      console.error(`[bridge] extension connected (version=${this.client.version ?? "unknown"})`);
    }

    this.eventHandler?.(frame);
  }

  private handleClose(socket: WebSocket): void {
    if (this.socket !== socket) {
      return; // a stale socket we already replaced
    }
    console.error("[bridge] extension disconnected");
    this.socket = null;
    this.client = null;
    this.rejectAllPending(new Error("EXTENSION_DISCONNECTED"));
    this.disconnectHandler?.();
  }

  private rejectAllPending(reason: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(reason);
      this.pending.delete(id);
    }
  }

  sendRequest<T>(method: BridgeRequestMethod, params?: unknown, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
    if (!this.isConnected() || !this.socket) {
      return Promise.reject(new Error("EXTENSION_DISCONNECTED"));
    }
    const socket = this.socket;

    const id = randomUUID();
    const request: BridgeRequest = { kind: "request", id, method, params };

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("REQUEST_TIMEOUT"));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      console.error(`[bridge] -> request id=${id} method=${method}`);
      socket.send(JSON.stringify(request));
    });
  }

  close(): void {
    this.rejectAllPending(new Error("SERVER_SHUTTING_DOWN"));
    this.socket?.close();
    this.wss.close();
    console.error("[bridge] WebSocket server closed");
  }
}
