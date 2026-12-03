import { WebSocketServer, WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import { AGENT_METHOD_LIST_CLIENTS, DEFAULT_WS_PORT, } from "./schema.js";
export class Bridge {
    wss = null;
    clients = new Map();
    pending = new Map();
    port;
    clientsChanged = null;
    constructor(port = DEFAULT_WS_PORT) {
        this.port = port;
    }
    /** Notify when any WebSocket client connects or disconnects (agent + plugin). */
    onClientsChanged(handler) {
        this.clientsChanged = handler;
    }
    /** Total open sockets (including pre-hello); used for idle shutdown. */
    clientCount() {
        return this.clients.size;
    }
    start() {
        return new Promise((resolve, reject) => {
            const wss = new WebSocketServer({ host: "127.0.0.1", port: this.port });
            this.wss = wss;
            wss.on("listening", () => resolve(this.port));
            wss.on("error", (err) => {
                if (err.code === "EADDRINUSE") {
                    reject(new Error(`端口 ${this.port} 已被占用。若已是 gy_jsdesign_mcp_bridge daemon 可忽略；否则结束占用进程或设置 JSDESIGN_MCP_PORT。`));
                    return;
                }
                reject(err);
            });
            wss.on("connection", (ws) => {
                const clientId = randomUUID();
                const client = {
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
                    this.rejectPendingForClient(clientId, new Error("插件连接在调用过程中断开（面板切到后台、页面刷新或 daemon 重启都会触发）。本次调用未完成，请直接重试。"));
                    this.removeClient(clientId);
                });
                ws.on("error", () => {
                    this.rejectPendingForClient(clientId, new Error("插件连接异常中断，本次调用未完成，请直接重试。"));
                    this.removeClient(clientId);
                });
                this.send(ws, {
                    type: "hello",
                    clientId,
                });
            });
        });
    }
    stop() {
        for (const [, p] of this.pending) {
            clearTimeout(p.timer);
            p.reject(new Error("Bridge stopped"));
        }
        this.pending.clear();
        for (const c of this.clients.values()) {
            try {
                c.ws.close();
            }
            catch {
                /* ignore */
            }
        }
        this.clients.clear();
        this.wss?.close();
        this.wss = null;
    }
    removeClient(clientId) {
        if (!this.clients.delete(clientId))
            return;
        this.emitClientsChanged();
    }
    rejectPendingForClient(clientId, err) {
        for (const [id, p] of this.pending) {
            if (p.clientId !== clientId)
                continue;
            clearTimeout(p.timer);
            this.pending.delete(id);
            p.reject(err);
        }
    }
    emitClientsChanged() {
        this.clientsChanged?.(this.clients.size);
    }
    async listClients() {
        return [...this.clients.values()]
            .filter((c) => c.role === "plugin")
            .map((c) => ({
            id: c.id,
            documentName: c.documentName,
            pageName: c.pageName,
            lastSeen: c.lastSeen,
        }));
    }
    pluginList() {
        return [...this.clients.values()].filter((c) => c.role === "plugin");
    }
    /**
     * 等插件连上来。
     *
     * daemon 刚被拉起（空闲退出后由 MCP 进程重新 spawn）或插件正在重连时，
     * 这中间有 2 秒左右的空窗。此时直接报「插件未连接」会让用户觉得工具坏了，
     * 所以给一小段宽限期，等不到再如实报错。
     */
    async waitForPlugin(timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (this.pluginList().length > 0)
                return;
            await new Promise((r) => setTimeout(r, 200));
        }
    }
    /**
     * 解析目标插件连接。
     *
     * clientId 是 WebSocket 连接级临时 id（每次重连都换），不是文档级稳定标识。
     * 插件面板在后台被节流时会反复断连重连，id 每隔几秒就变一次，所以「缓存 id
     * 复用」必然失效。这里做两层兜底：
     *   1. 不传 clientId → 用当前唯一/第一个在线文档（无歧义）
     *   2. 传了但已失效 → 若恰好只有 1 个文档在线，直接用它（无歧义），并标记 fallback
     * 只有「多文档 + id 失效」才报错，因为此时确实分不清目标。
     */
    resolvePlugin(clientId) {
        const plugins = this.pluginList();
        if (clientId) {
            const hit = this.clients.get(clientId);
            if (hit && hit.role === "plugin")
                return { client: hit };
            if (plugins.length === 1) {
                return { client: plugins[0], fallbackFrom: clientId };
            }
            return { client: null };
        }
        return { client: plugins[0] ?? null };
    }
    getPrimaryPlugin(clientId) {
        return this.resolvePlugin(clientId).client;
    }
    async call(method, params = {}, options = {}) {
        let { client, fallbackFrom } = this.resolvePlugin(options.clientId);
        if (!client) {
            // 刚拉起 daemon / 插件正在重连：先等一会儿再判定为「真的没连」
            await this.waitForPlugin(4_000);
            ({ client, fallbackFrom } = this.resolvePlugin(options.clientId));
        }
        if (!client) {
            const plugins = this.pluginList();
            if (plugins.length === 0) {
                throw new Error(options.clientId
                    ? `未找到 clientId=${options.clientId} 的已连接文档，且当前没有任何插件在线。请在即时设计中打开「GY Design MCP Bridge」插件，并确认状态为「已连接」。`
                    : "即时设计插件未连接。请在即时设计中打开「GY Design MCP Bridge」插件，并确认状态为「已连接」。");
            }
            // 多文档 + 指定 id 失效：列出候选让 Agent 直接选，别让它去猜
            const list = plugins
                .map((p) => `  - ${p.id}  ${p.documentName ?? "(未命名文档)"} / ${p.pageName ?? "-"}`)
                .join("\n");
            throw new Error(`未找到 clientId=${options.clientId} 的已连接文档（插件重连后 id 会变，不要缓存）。\n当前在线的 ${plugins.length} 个文档：\n${list}\n请从上面挑一个 clientId 重试，或省略 clientId 使用第一个。`);
        }
        if (fallbackFrom) {
            console.error(`[gy_jsdesign_mcp_bridge] clientId ${fallbackFrom} 已失效（插件重连），自动回落到当前唯一在线文档 ${client.id} (${client.documentName ?? "?"})`);
        }
        const id = randomUUID();
        const timeoutMs = options.timeoutMs ?? 60_000;
        const req = { type: "rpc", id, method, params };
        const resultPromise = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`调用 ${method} 超时（${timeoutMs}ms）`));
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer, clientId: client.id });
        });
        this.send(client.ws, req);
        const value = await resultPromise;
        // 把「你的 id 过期了，我自动换成了当前文档」显式告诉 Agent，
        // 否则它会继续复用上下文里的旧 id，陷入反复报错。
        if (fallbackFrom && value && typeof value === "object" && !Array.isArray(value)) {
            return {
                ...value,
                _clientIdFallback: {
                    requested: fallbackFrom,
                    used: client.id,
                    documentName: client.documentName,
                    note: `传入的 clientId 已失效（插件重连后 id 会变）。本次已自动使用当前唯一在线文档「${client.documentName ?? "未命名"}」。请勿在后续调用中继续复用旧 clientId，改为省略 clientId 或重新调用 get_connection_status。`,
                },
            };
        }
        return value;
    }
    onMessage(client, text) {
        let msg;
        try {
            msg = JSON.parse(text);
        }
        catch {
            return;
        }
        client.lastSeen = Date.now();
        if (msg.type === "hello") {
            if (msg.role === "agent") {
                client.role = "agent";
            }
            else {
                client.role = "plugin";
                client.documentName = msg.documentName;
                client.pageName = msg.pageName;
            }
            return;
        }
        if (msg.type === "heartbeat") {
            return;
        }
        if (msg.type === "agent-rpc") {
            if (client.role !== "agent")
                return;
            void this.handleAgentRpc(client, msg);
            return;
        }
        if (msg.type === "rpc-result") {
            const pending = this.pending.get(msg.id);
            if (!pending)
                return;
            clearTimeout(pending.timer);
            this.pending.delete(msg.id);
            const res = msg;
            if (res.ok) {
                pending.resolve(res.result);
            }
            else {
                pending.reject(new Error(res.error || "插件返回错误"));
            }
        }
    }
    async handleAgentRpc(agent, msg) {
        const reply = (payload) => {
            this.send(agent.ws, {
                type: "agent-rpc-result",
                id: msg.id,
                ...payload,
            });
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
        }
        catch (e) {
            reply({
                ok: false,
                error: e instanceof Error ? e.message : String(e),
            });
        }
    }
    send(ws, msg) {
        if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(msg));
        }
    }
}
