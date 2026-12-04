import { WebSocketServer, WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_METHOD_LIST_CLIENTS,
  DEFAULT_WS_PORT,
  type AgentRpcRequest,
  type AgentRpcResponse,
  type BridgeHello,
  type BridgeMessage,
  type ClientRole,
  type RpcRequest,
  type RpcResponse,
} from "./schema.js";

const STATE_DIR = join(tmpdir(), "gy_jsdesign_mcp_bridge");
const PIN_FILE = join(STATE_DIR, "pinned-document.json");

type Pending = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  /** 归属的插件连接，断连时用来快速失败而不是干等 timeout */
  clientId: string;
};

export type BridgeClientInfo = {
  id: string;
  documentName?: string;
  documentId?: string;
  pageName?: string;
  lastSeen: number;
  /** 是否是当前默认文档（省略 clientId 时会落到它） */
  isDefault?: boolean;
};

export type ConnectedClient = {
  id: string;
  ws: WebSocket;
  role: ClientRole;
  documentName?: string;
  documentId?: string;
  pageName?: string;
  lastSeen: number;
};

/** Shared surface used by MCP tools (in-process Bridge or remote AgentClient). */
export interface BridgeLike {
  listClients(): Promise<BridgeClientInfo[]>;
  call(
    method: string,
    params?: Record<string, unknown>,
    options?: { clientId?: string; timeoutMs?: number },
  ): Promise<unknown>;
}

export class Bridge implements BridgeLike {
  private wss: WebSocketServer | null = null;
  private clients = new Map<string, ConnectedClient>();
  private pending = new Map<string, Pending>();
  private port: number;
  private clientsChanged: ((count: number) => void) | null = null;
  /**
   * 当前默认文档的稳定标识。
   *
   * 不能存 clientId —— 它是连接级临时 id，插件重连就换。这里存的是
   * `id:<jsDesign.root.id>`（首选，跨重连稳定）或 `name:<文档名>`（旧插件兜底）。
   * 持久化到磁盘，daemon 空闲退出重启后默认文档不丢。
   */
  private pinnedKey: string | null = null;
  /** 默认文档的展示名，仅用于离线时给出可读提示（不参与匹配）。 */
  private pinnedName: string | null = null;
  private pinWarned = false;

  constructor(port = DEFAULT_WS_PORT) {
    this.port = port;
    this.loadPin();
  }

  private loadPin(): void {
    try {
      const raw = JSON.parse(readFileSync(PIN_FILE, "utf8")) as {
        key?: unknown;
        name?: unknown;
      };
      if (typeof raw.key === "string" && raw.key) this.pinnedKey = raw.key;
      if (typeof raw.name === "string" && raw.name) this.pinnedName = raw.name;
    } catch {
      /* 首次运行或文件损坏：当作未锁定 */
    }
  }

  private savePin(): void {
    // mkdir 与 write 分开处理：某些运行环境里 mkdirSync 对「目录已存在」
    // 会抛错，若共用一个 try 会把后面的写入一起吞掉（表现为 pin 只在内存生效）。
    try {
      if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
    } catch {
      /* 目录可能已被并发创建，继续尝试写入 */
    }
    try {
      writeFileSync(
        PIN_FILE,
        JSON.stringify({ key: this.pinnedKey, name: this.pinnedName, at: Date.now() }),
        "utf8",
      );
    } catch (err) {
      // 不阻断调用，但留痕一次：否则「默认文档重启后丢失」会变成难以定位的静默问题。
      // 注意某些受限运行环境里常驻进程的写入上下文会失效（execution attempt 已关闭），
      // 这属于环境限制，只在首次失败时提示，避免刷屏。
      if (!this.pinWarned) {
        this.pinWarned = true;
        console.error(
          `[gy_jsdesign_mcp_bridge] 默认文档持久化不可用（${PIN_FILE}）：${
            err instanceof Error ? err.message : String(err)
          }。本次会话内仍会记住默认文档，daemon 重启后会重新选择。`,
        );
      }
    }
  }

  /** 文档身份：优先即时设计的 root.id，旧插件没有则退化为文档名。 */
  private docKey(c: ConnectedClient): string | null {
    if (c.documentId) return `id:${c.documentId}`;
    if (c.documentName) return `name:${c.documentName}`;
    return null;
  }

  /** 把某个连接设为默认文档（值没变就不写盘）。 */
  private pin(c: ConnectedClient): void {
    const key = this.docKey(c);
    if (!key) return;
    const name = c.documentName ?? null;
    if (key === this.pinnedKey && name === this.pinnedName) return;
    this.pinnedKey = key;
    this.pinnedName = name;
    this.savePin();
  }

  /**
   * 连接是否就是当前默认文档。
   *
   * 兼容旧 pin：升级前插件不上报 documentId，pin 里存的是 `name:<文档名>`；
   * 升级后同一个文档的 key 变成 `id:<root.id>`，直接比字符串会认不回来。
   */
  private matchesPin(c: ConnectedClient): boolean {
    if (!this.pinnedKey) return false;
    if (this.docKey(c) === this.pinnedKey) return true;
    return (
      this.pinnedKey.startsWith("name:") &&
      c.documentName === this.pinnedKey.slice(5)
    );
  }

  /** 当前默认文档的展示名（用于提示与 get_connection_status）。 */
  private pinnedLabel(): string | null {
    if (!this.pinnedKey) return null;
    const hit = this.pluginList().find((c) => this.matchesPin(c));
    if (hit) return hit.documentName ?? hit.documentId ?? "未命名";
    if (this.pinnedName) return this.pinnedName;
    return this.pinnedKey.startsWith("name:")
      ? this.pinnedKey.slice(5)
      : this.pinnedKey;
  }

  /** Notify when any WebSocket client connects or disconnects (agent + plugin). */
  onClientsChanged(handler: (count: number) => void): void {
    this.clientsChanged = handler;
  }

  /** Total open sockets (including pre-hello); used for idle shutdown. */
  clientCount(): number {
    return this.clients.size;
  }

  start(): Promise<number> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({ host: "127.0.0.1", port: this.port });
      this.wss = wss;

      wss.on("listening", () => resolve(this.port));
      wss.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE") {
          reject(
            new Error(
              `端口 ${this.port} 已被占用。若已是 gy_jsdesign_mcp_bridge daemon 可忽略；否则结束占用进程或设置 JSDESIGN_MCP_PORT。`,
            ),
          );
          return;
        }
        reject(err);
      });

      wss.on("connection", (ws) => {
        const clientId = randomUUID();
        const client: ConnectedClient = {
          id: clientId,
          ws,
          role: "plugin",
          lastSeen: Date.now(),
        };
        this.clients.set(clientId, client);
        this.emitClientsChanged();

        ws.on("message", (raw) => {
          this.onMessage(client, raw.toString());
        });

        ws.on("close", () => {
          // 插件重连时旧连接上的在途请求永远不会回来，直接快速失败，
          // 否则 Agent 要干等到 120–180s 超时才报错。
          this.rejectPendingForClient(
            clientId,
            new Error(
              "插件连接在调用过程中断开（面板切到后台、页面刷新或 daemon 重启都会触发）。本次调用未完成，请直接重试。",
            ),
          );
          this.removeClient(clientId);
        });

        ws.on("error", () => {
          this.rejectPendingForClient(
            clientId,
            new Error("插件连接异常中断，本次调用未完成，请直接重试。"),
          );
          this.removeClient(clientId);
        });

        this.send(ws, {
          type: "hello",
          clientId,
        } satisfies BridgeHello);
      });
    });
  }

  stop(): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("Bridge stopped"));
    }
    this.pending.clear();
    for (const c of this.clients.values()) {
      try {
        c.ws.close();
      } catch {
        /* ignore */
      }
    }
    this.clients.clear();
    this.wss?.close();
    this.wss = null;
  }

  private removeClient(clientId: string): void {
    if (!this.clients.delete(clientId)) return;
    this.emitClientsChanged();
  }

  private rejectPendingForClient(clientId: string, err: Error): void {
    for (const [id, p] of this.pending) {
      if (p.clientId !== clientId) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(err);
    }
  }

  private emitClientsChanged(): void {
    this.clientsChanged?.(this.clients.size);
  }

  async listClients(): Promise<BridgeClientInfo[]> {
    return [...this.clients.values()]
      .filter((c) => c.role === "plugin")
      .map((c) => ({
        id: c.id,
        documentName: c.documentName,
        documentId: c.documentId,
        pageName: c.pageName,
        lastSeen: c.lastSeen,
        isDefault: this.matchesPin(c),
      }));
  }

  private pluginList(): ConnectedClient[] {
    return [...this.clients.values()].filter((c) => c.role === "plugin");
  }

  /**
   * 等插件连上来。
   *
   * daemon 刚被拉起（空闲退出后由 MCP 进程重新 spawn）或插件正在重连时，
   * 这中间有 2 秒左右的空窗。此时直接报「插件未连接」会让用户觉得工具坏了，
   * 所以给一小段宽限期，等不到再如实报错。
   */
  private async waitForPlugin(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.pluginList().length > 0) return;
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  /** 等默认文档重连回来（面板切后台会短暂断开，不要立刻判定它已关闭）。 */
  private async waitForPinned(timeoutMs: number): Promise<void> {
    if (!this.pinnedKey) return;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.pluginList().some((c) => this.matchesPin(c))) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /**
   * 解析目标插件连接。
   *
   * clientId 是 WebSocket 连接级临时 id（每次重连都换），不是文档级稳定标识。
   * 所以这里锁定的是「文档身份」（documentId 优先），规则按优先级：
   *   1. 显式传了 clientId 且在线 → 用它，并把它设为默认文档
   *   2. 没传 clientId → 用已锁定的默认文档（重连换了 id 也能认回来）
   *   3. 默认文档暂时不在线 → 先等 2s 看是否只是重连；确实离线才切到第一个在线
   *   4. 从未锁定过 → 用第一个在线文档并锁定
   * 传了失效 clientId 且只有 1 个文档在线时，直接回落（无歧义）。
   */
  private async resolveTarget(clientId?: string): Promise<{
    client: ConnectedClient | null;
    fallbackFrom?: string;
    /** 原默认文档已离线，本次自动切换到了别的文档 */
    switchedFrom?: string;
  }> {
    const plugins = this.pluginList();

    if (clientId) {
      const hit = this.clients.get(clientId);
      if (hit && hit.role === "plugin") {
        this.pin(hit);
        return { client: hit };
      }
      if (plugins.length === 1) {
        this.pin(plugins[0]);
        return { client: plugins[0], fallbackFrom: clientId };
      }
      return { client: null };
    }

    if (this.pinnedKey) {
      const hit = plugins.find((c) => this.matchesPin(c));
      if (hit) return { client: hit };

      // 默认文档不在线：可能只是插件重连中（首次退避 2s），先给它一点时间
      await this.waitForPinned(3_000);
      const again = this.pluginList().find((c) => this.matchesPin(c));
      if (again) return { client: again };

      // 确实离线了：切到第一个在线文档，并明确告知调用方
      const first = this.pluginList()[0] ?? null;
      if (first) {
        const from = this.pinnedLabel();
        this.pin(first);
        return { client: first, switchedFrom: from ?? this.pinnedKey };
      }
      return { client: null };
    }

    const first = plugins[0] ?? null;
    if (first) this.pin(first);
    return { client: first };
  }

  async call(
    method: string,
    params: Record<string, unknown> = {},
    options: { clientId?: string; timeoutMs?: number } = {},
  ): Promise<unknown> {
    let { client, fallbackFrom, switchedFrom } = await this.resolveTarget(
      options.clientId,
    );
    if (!client) {
      // 刚拉起 daemon / 插件正在重连：先等一会儿再判定为「真的没连」
      await this.waitForPlugin(4_000);
      ({ client, fallbackFrom, switchedFrom } = await this.resolveTarget(
        options.clientId,
      ));
    }
    if (!client) {
      const plugins = this.pluginList();
      if (plugins.length === 0) {
        throw new Error(
          options.clientId
            ? `未找到 clientId=${options.clientId} 的已连接文档，且当前没有任何插件在线。请在即时设计中打开「GY Design MCP Bridge」插件，并确认状态为「已连接」。`
            : "即时设计插件未连接。请在即时设计中打开「GY Design MCP Bridge」插件，并确认状态为「已连接」。",
        );
      }
      // 多文档 + 指定 id 失效：列出候选让 Agent 直接选，别让它去猜
      const list = plugins
        .map(
          (p) =>
            `  - ${p.id}  ${p.documentName ?? "(未命名文档)"} / ${p.pageName ?? "-"}`,
        )
        .join("\n");
      throw new Error(
        `未找到 clientId=${options.clientId} 的已连接文档（插件重连后 id 会变，不要缓存）。\n当前在线的 ${plugins.length} 个文档：\n${list}\n请从上面挑一个 clientId 重试，或省略 clientId 使用默认文档。`,
      );
    }

    if (fallbackFrom) {
      console.error(
        `[gy_jsdesign_mcp_bridge] clientId ${fallbackFrom} 已失效（插件重连），自动回落到当前唯一在线文档 ${client.id} (${client.documentName ?? "?"})`,
      );
    }
    if (switchedFrom) {
      console.error(
        `[gy_jsdesign_mcp_bridge] 默认文档「${switchedFrom}」已离线，自动切换到「${client.documentName ?? "未命名"}」`,
      );
    }

    const id = randomUUID();
    const timeoutMs = options.timeoutMs ?? 60_000;
    const req: RpcRequest = { type: "rpc", id, method, params };

    const resultPromise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`调用 ${method} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, clientId: client.id });
    });

    this.send(client.ws, req);
    const value = await resultPromise;

    // 把「你的 id 过期了 / 默认文档换了」显式告诉 Agent，
    // 否则它会继续复用上下文里的旧 id，陷入反复报错。
    const extra: Record<string, unknown> = {};
    if (fallbackFrom) {
      extra._clientIdFallback = {
        requested: fallbackFrom,
        used: client.id,
        documentName: client.documentName,
        note: `传入的 clientId 已失效（插件重连后 id 会变）。本次已自动使用当前唯一在线文档「${client.documentName ?? "未命名"}」。请勿在后续调用中继续复用旧 clientId，改为省略 clientId 或重新调用 get_connection_status。`,
      };
    }
    if (switchedFrom) {
      extra._defaultDocumentSwitched = {
        from: switchedFrom,
        to: client.documentName ?? "未命名",
        note: `原默认文档「${switchedFrom}」已离线，默认文档自动切换为「${client.documentName ?? "未命名"}」。若这不是你要操作的文档，请重新调用 get_connection_status 并显式传入目标文档的 clientId。`,
      };
    }
    if (
      Object.keys(extra).length > 0 &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      return { ...(value as Record<string, unknown>), ...extra };
    }

    return value;
  }

  private onMessage(client: ConnectedClient, text: string): void {
    let msg: BridgeMessage;
    try {
      msg = JSON.parse(text) as BridgeMessage;
    } catch {
      return;
    }

    client.lastSeen = Date.now();

    if (msg.type === "hello") {
      if (msg.role === "agent") {
        client.role = "agent";
      } else {
        client.role = "plugin";
        client.documentName = msg.documentName;
        client.documentId = msg.documentId;
        client.pageName = msg.pageName;
      }
      return;
    }

    if (msg.type === "heartbeat") {
      return;
    }

    if (msg.type === "agent-rpc") {
      if (client.role !== "agent") return;
      void this.handleAgentRpc(client, msg);
      return;
    }

    if (msg.type === "rpc-result") {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(msg.id);
      const res = msg as RpcResponse;
      if (res.ok) {
        pending.resolve(res.result);
      } else {
        pending.reject(new Error(res.error || "插件返回错误"));
      }
    }
  }

  private async handleAgentRpc(
    agent: ConnectedClient,
    msg: AgentRpcRequest,
  ): Promise<void> {
    const reply = (payload: Omit<AgentRpcResponse, "type" | "id">) => {
      this.send(agent.ws, {
        type: "agent-rpc-result",
        id: msg.id,
        ...payload,
      } satisfies AgentRpcResponse);
    };

    try {
      if (msg.method === AGENT_METHOD_LIST_CLIENTS) {
        const clients = await this.listClients();
        reply({ ok: true, result: clients });
        return;
      }

      const result = await this.call(msg.method, msg.params || {}, {
        clientId: msg.clientId,
      });
      reply({ ok: true, result });
    } catch (e) {
      reply({
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  private send(ws: WebSocket, msg: BridgeMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }
}
