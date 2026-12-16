import type { ProviderListResult, ProviderQuotaResult, ProviderSignInParams, ProviderSignInResult } from '@wrenyard/protocol/provider';
import type { GatewayConnection as WrenyardGatewayConnection } from '@wrenyard/ai-protocol';
import type {
  GatewayHealthResult as WrenyardGatewayHealthResult,
  GatewaySettings as WrenyardGatewaySettings,
  GatewaySettingsSaveInput as WrenyardGatewaySettingsSaveInput,
  GatewaySettingsSaveResult as WrenyardGatewaySettingsSaveResult,
} from '@wrenyard/protocol/gateway';
import { assertChannelScope } from './transport/jsonrpc-client.ts';
import { createConnection, type Socket } from "node:net";
import { protocolVersionMismatchMessage, WRENYARD_PROTOCOL_VERSION } from "./transport/index.ts";

/**
 * Canonical Wrenyard IPC protocol version, re-exported from the transport
 * module so `@wrenyard/control` and `@wrenyard/control/transport`
 * share exactly one definition.
 */
export { WRENYARD_PROTOCOL_VERSION } from "./transport/index.ts";

import {
  resolveWrenyardIpcPath,
  defaultWrenyardIpcPath,
  normalizeWrenyardIpcPath,
  type WrenyardIpcEnvironment,
  type WrenyardIpcPathOptions,
} from "./ipc-path.ts";

/**
 * Shared IPC path resolution and the canonical default control socket live in
 * `./ipc-path.ts`, so every Wrenyard IPC client (control, daemon,
 * cli) resolves the same endpoint. Re-exported here as the public
 * `@wrenyard/control` surface.
 */
export {
  resolveWrenyardIpcPath,
  defaultWrenyardIpcPath,
  normalizeWrenyardIpcPath,
  type WrenyardIpcEnvironment,
  type WrenyardIpcPathOptions,
};

export interface WrenyardIpcClientOptions {
  /** Filesystem path of the control socket. */
  path: string;
  /** Default timeout per request in milliseconds. */
  requestTimeoutMs?: number;
}

export interface WrenyardIpcRequestOptions {
  /** Timeout in milliseconds for this request, overriding the client default. Pass null to disable the transport deadline. */
  timeoutMs?: number | null;
}

export type {
  GatewayConnection as WrenyardGatewayConnection,
  GatewayModel as WrenyardGatewayModel,
  GatewayModelPricing as WrenyardGatewayModelPricing,
  GatewayProtocol as WrenyardGatewayProtocol,
} from '@wrenyard/ai-protocol';
export type {
  GatewayHealthResult as WrenyardGatewayHealthResult,
  GatewayEffectiveConnection as WrenyardGatewayEffectiveConnection,
  GatewayPortChoice as WrenyardGatewayPortChoice,
  GatewayPortMode as WrenyardGatewayPortMode,
  GatewaySettings as WrenyardGatewaySettings,
  GatewaySettingsSaveInput as WrenyardGatewaySettingsSaveInput,
  GatewaySettingsSaveResult as WrenyardGatewaySettingsSaveResult,
  GatewayTokenReplacement as WrenyardGatewayTokenReplacement,
} from '@wrenyard/protocol/gateway';

export type WrenyardProviderStatus = ProviderListResult['providers'][number];

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: unknown) => void;
  timer?: NodeJS.Timeout;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: {
    code?: number;
    message?: string;
    data?: unknown;
  };
}

/** Error raised when the peer returns a JSON-RPC error reply. */
export class WrenyardRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "WrenyardRpcError";
    this.code = code;
    if (data !== undefined) {
      this.data = data;
    }
  }
}

/**
 * Error raised when a request's transport deadline elapses before a reply.
 * `transportConnected` records whether the socket was still open at that
 * moment: an open socket means the peer is reachable but did not answer in
 * time, which is distinct from a lost transport.
 */
export class WrenyardRpcTimeoutError extends Error {
  readonly transportConnected: boolean;

  constructor(timeoutMs: number, method: string, transportConnected: boolean) {
    super(`Wrenyard RPC request timed out after ${timeoutMs}ms (method: ${method})`);
    this.name = "WrenyardRpcTimeoutError";
    this.transportConnected = transportConnected;
  }
}

/**
 * Dependency-free NDJSON JSON-RPC 2.0 client over a node:net socket.
 * Frames are newline-delimited; partial frames are buffered until complete.
 */
export class WrenyardIpcClient {
  private readonly socketPath: string;
  private readonly socket: Socket;
  private readonly defaultTimeoutMs: number;
  private readonly pending = new Map<number, PendingRequest>();
  private buffer = "";
  private nextId = 1;
  private closed = false;
  private handshake?: Promise<void>;

  constructor(options: WrenyardIpcClientOptions) {
    this.socketPath = options.path;
    this.defaultTimeoutMs = options.requestTimeoutMs ?? 30_000;

    this.socket = createConnection(this.socketPath);
    this.socket.setEncoding("utf8");
    this.socket.on("data", (chunk: string) => this.handleData(chunk));
    this.socket.on("error", (error: Error) => this.handleError(error));
    this.socket.on("close", () => this.handleClose());
  }

  /** The socket endpoint this client is connected to. */
  get endpoint(): string {
    return this.socketPath;
  }

  /**
   * Send a JSON-RPC request and resolve with the response result.
   *
   * The first business request completes the version-checked `health.ping`
   * handshake; a mismatch (including a missing daemon version) fails closed,
   * rejecting every queued request and destroying the socket.
   */
  async request<TResult>(
    method: string,
    params?: unknown,
    options?: WrenyardIpcRequestOptions,
  ): Promise<TResult> {
    assertChannelScope(method, params);
    return this.ensureHandshake().then(() => this.sendRequest<TResult>(method, params, options));
  }

  /** Resolve the daemon-local Model Gateway connection. Available over IPC only. */
  gatewayConnection(options?: WrenyardIpcRequestOptions): Promise<WrenyardGatewayConnection> {
    return this.request<WrenyardGatewayConnection>('gateway.connection', {}, options);
  }

  /**
   * Read the persisted gateway access settings and the effective connection.
   * Available over IPC only. The saved port choice is separate from the
   * effective host/port/base URLs, and a persisted token is reported as a
   * boolean rather than returned.
   */
  gatewaySettings(options?: WrenyardIpcRequestOptions): Promise<WrenyardGatewaySettings> {
    return this.request<WrenyardGatewaySettings>('gateway.settings', {}, options);
  }

  /** Read passive per-route gateway health from recent traffic. IPC-only. */
  gatewayHealth(options?: WrenyardIpcRequestOptions): Promise<WrenyardGatewayHealthResult> {
    return this.request<WrenyardGatewayHealthResult>('gateway.health', {}, options);
  }

  /**
   * Persist a gateway port/token change through the daemon's local IPC channel.
   * The running gateway is not rebound: the change applies at the next bind.
   * Replacing the token requires `confirmTokenReplacement: true` and the result
   * carries a warning that existing external clients must update credentials.
   */
  gatewaySettingsSave(
    input: WrenyardGatewaySettingsSaveInput,
    options?: WrenyardIpcRequestOptions,
  ): Promise<WrenyardGatewaySettingsSaveResult> {
    return this.request<WrenyardGatewaySettingsSaveResult>('gateway.settings.save', input, options);
  }

  /** Read the daemon-owned provider Catalog and authentication state. */
  providerList(options?: WrenyardIpcRequestOptions): Promise<{ providers: WrenyardProviderStatus[] }> {
    return this.request('provider.list', {}, options);
  }

  /**
   * Read the daemon-owned provider quota projection. The daemon owns quota
   * acquisition and interpretation; the caller only forwards `forceRefresh`
   * and projects the returned provider rows.
   */
  providerQuota(forceRefresh = false, options?: WrenyardIpcRequestOptions): Promise<ProviderQuotaResult> {
    return this.request('provider.quota', { forceRefresh }, { timeoutMs: 45_000, ...options });
  }
  /** Store a managed provider API key through the daemon's local IPC channel. */
  providerConfigure(providerId: string, key: string, options?: WrenyardIpcRequestOptions): Promise<{ ok: true }> {
    return this.request('provider.configure', { providerId, key }, options);
  }

  /** Start or resume WorkBuddy browser sign-in through the daemon-owned provider auth flow. */
  providerSignIn(
    provider: ProviderSignInParams['provider'],
    options?: WrenyardIpcRequestOptions,
  ): Promise<ProviderSignInResult> {
    return this.request<ProviderSignInResult>('provider.signIn', { provider }, options);
  }


  /** Destroy the socket and reject every request still awaiting a reply. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    this.settlePending(new Error("WrenyardIpcClient closed before response"));
  }

  private ensureHandshake(): Promise<void> {
    this.handshake ??= this.performHandshake();
    return this.handshake;
  }

  private async performHandshake(): Promise<void> {
    try {
      const result = await this.sendRequest<{ protocolVersion?: unknown }>(
        "health.ping",
        { protocolVersion: WRENYARD_PROTOCOL_VERSION },
      );
      const daemonVersion = result && typeof result === "object"
        ? (result as { protocolVersion?: unknown }).protocolVersion
        : undefined;
      if (daemonVersion !== WRENYARD_PROTOCOL_VERSION) {
        throw new Error(
          protocolVersionMismatchMessage(WRENYARD_PROTOCOL_VERSION, daemonVersion),
        );
      }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.failClosed(failure);
      throw failure;
    }
  }

  /** Mark the client dead, reject every pending request and destroy the socket. */
  private failClosed(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    this.settlePending(error);
  }

  private sendRequest<TResult>(
    method: string,
    params?: unknown,
    options?: WrenyardIpcRequestOptions,
  ): Promise<TResult> {
    if (this.closed) {
      return Promise.reject(new Error("WrenyardIpcClient is closed"));
    }

    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: params === undefined ? {} : params,
    });

    return new Promise<TResult>((resolve, reject) => {
      const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
      // An explicit null timeout disables the transport deadline.
      const timer = options?.timeoutMs === null
        ? undefined
        : setTimeout(() => {
          this.pending.delete(id);
          // Read the socket before the handshake's failClosed path can destroy
          // it, so a stalled-but-connected peer is not reported as a disconnect.
          reject(
            new WrenyardRpcTimeoutError(
              timeoutMs,
              method,
              this.socket.readyState === "open",
            ),
          );
        }, timeoutMs);

      this.pending.set(id, {
        resolve: (result) => resolve(result as TResult),
        reject,
        timer,
      });

      this.socket.write(payload + "\n");
    });
  }

  private handleData(chunk: string): void {
    this.buffer += chunk;

    let newlineIndex: number;
    while ((newlineIndex = this.buffer.indexOf("\n")) !== -1) {
      const frame = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      this.handleFrame(frame);
    }
  }

  private handleFrame(frame: string): void {
    if (frame.trim() === "") return;

    let message: JsonRpcResponse;
    try {
      message = JSON.parse(frame) as JsonRpcResponse;
    } catch {
      // Malformed frames are ignored; the connection stays healthy.
      return;
    }

    if (message.id === undefined || message.id === null) {
      return; // Notifications have no id; nothing to settle.
    }

    const id = Number(message.id);
    const pending = this.pending.get(id);
    if (!pending) return;

    this.pending.delete(id);
    clearTimeout(pending.timer);

    if (message.error !== undefined && message.error !== null) {
      pending.reject(
        new WrenyardRpcError(
          message.error.code ?? 0,
          message.error.message ?? "Wrenyard RPC error",
          message.error.data,
        ),
      );
      return;
    }

    pending.resolve(message.result);
  }

  private handleError(error: Error): void {
    this.settlePending(error);
  }

  private handleClose(): void {
    this.settlePending(new Error("Wrenyard IPC connection closed"));
  }

  private settlePending(error: Error): void {
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}
