import { WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AGENT_METHOD_LIST_CLIENTS, DEFAULT_WS_PORT, } from "./schema.js";
function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}
/**
 * 以脱离方式启动 daemon。
 *
 * 注意入口必须是 `dist/index.js`（MCP 主入口），不是本文件 ——
 * 本文件被编译成 `dist/agent-client.js`，直接跑它不会进 main()。
 */
export function spawnDaemonDetached(port = DEFAULT_WS_PORT) {
    const entry = fileURLToPath(new URL("./index.js", import.meta.url));
    const child = spawn(process.execPath, [entry, "daemon"], {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, JSDESIGN_MCP_PORT: String(port) },
        windowsHide: true,
    });
    child.unref();
    console.error(`[gy_jsdesign_mcp_bridge] spawned daemon (pid ${child.pid ?? "?"}) on port ${port}`);
}
/**
 * MCP stdio 进程侧：作为 agent 连接到 daemon，转发工具调用。
 *
 * daemon 在无客户端空闲 15 分钟后会自行退出（DEFAULT_IDLE_MS），而 MCP 进程
 * 往往活得比它久。因此这里必须支持「惰性自愈」：调用时若连接已断，就重连；
 * 重连不上就重新拉起 daemon。否则用户离开一会儿回来，整个 MCP 会话就废了，
 * 只能重开会话 —— 而重开会话又会带来 clientId 全变的一串连带问题。
 */
export class AgentClient {
    ws = null;
    pending = new Map();
    port;
    assignedId = null;
    reconnecting = null;
    closedByUser = false;
    autoReconnect;
    constructor(port = DEFAULT_WS_PORT, autoReconnect = true) {
        this.port = port;
        this.autoReconnect = autoReconnect;
    }
    get url() {
        return `ws://127.0.0.1:${this.port}`;
    }
    isOpen() {
        return !!this.ws && this.ws.readyState === WebSocket.OPEN;
    }
    /** Connect and complete agent hello handshake. */
    connect(timeoutMs = 5_000) {
        return new Promise((resolve, reject) => {
            this.assignedId = null;
            const ws = new WebSocket(this.url);
            let settled = false;
            const fail = (err) => {
                if (settled)
                    return;
                settled = true;
                cleanup();
                reject(err);
            };
            const ok = () => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                this.closedByUser = false;
                resolve();
            };
            const timer = setTimeout(() => {
                fail(new Error(`连接 daemon 超时（${this.url}）`));
                try {
                    ws.close();
                }
                catch {
                    /* ignore */
                }
            }, timeoutMs);
            const cleanup = () => {
                clearTimeout(timer);
                ws.removeAllListeners();
            };
            ws.on("open", () => {
                // wait for server hello then send agent hello
            });
            ws.on("message", (raw) => {
                let msg;
                try {
                    msg = JSON.parse(raw.toString());
                }
                catch {
                    return;
                }
                if (msg.type === "hello" && !this.assignedId) {
                    this.assignedId = msg.clientId;
                    this.ws = ws;
                    this.send({
                        type: "hello",
                        clientId: msg.clientId,
                        role: "agent",
                    });
                    ok();
                    return;
                }
                if (msg.type === "agent-rpc-result") {
                    this.onAgentResult(msg);
                }
            });
            ws.on("error", (err) => {
                fail(err instanceof Error ? err : new Error(String(err)));
            });
            ws.on("close", () => {
                if (!settled) {
                    fail(new Error(`daemon 连接已关闭（${this.url}）`));
                    return;
                }
                // 已建立的连接断了：只清状态，不在事件里主动重连（避免连接风暴）。
                // 下一次 call() 会通过 ensureConnected() 惰性恢复。
                if (this.ws === ws)
                    this.ws = null;
                for (const [, p] of this.pending) {
                    clearTimeout(p.timer);
                    p.reject(new Error("与 daemon 的连接已断开，本次调用未完成，请重试"));
                }
                this.pending.clear();
            });
        });
    }
    /** 用户主动关闭：之后不再自动重连。 */
    close() {
        this.closedByUser = true;
        this.teardown();
    }
    teardown() {
        for (const [, p] of this.pending) {
            clearTimeout(p.timer);
            p.reject(new Error("AgentClient closed"));
        }
        this.pending.clear();
        try {
            this.ws?.close();
        }
        catch {
            /* ignore */
        }
        this.ws = null;
    }
    /**
     * 惰性自愈：连接不可用时重连，必要时重新拉起 daemon。
     * 并发调用共用同一个重连 promise，不会打出多条连接。
     */
    ensureConnected() {
        if (this.isOpen())
            return Promise.resolve();
        if (this.closedByUser) {
            return Promise.reject(new Error("AgentClient 已关闭"));
        }
        if (!this.autoReconnect) {
            return Promise.reject(new Error("未连接到 gy_jsdesign_mcp_bridge daemon。请确认守护进程已在固定端口运行。"));
        }
        if (!this.reconnecting) {
            this.reconnecting = this.doReconnect().finally(() => {
                this.reconnecting = null;
            });
        }
        return this.reconnecting;
    }
    async doReconnect() {
        // 1) daemon 还在（最常见：只是 socket 断了）→ 直接重连
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                this.teardown();
                await this.connect(2_000);
                console.error("[gy_jsdesign_mcp_bridge] 已重新连接到 daemon");
                return;
            }
            catch {
                this.teardown();
                if (attempt === 0)
                    await sleep(300);
            }
        }
        // 2) daemon 可能因空闲退出了 → 探活一次再决定是否拉起
        if (!(await probeDaemon(this.port, 1_500))) {
            spawnDaemonDetached(this.port);
        }
        // 3) 等 daemon 就绪
        for (let i = 0; i < 20; i++) {
            await sleep(200 + i * 50);
            if (!(await probeDaemon(this.port, 1_000)))
                continue;
            try {
                this.teardown();
                await this.connect(3_000);
                console.error("[gy_jsdesign_mcp_bridge] 已重新连接到 daemon");
                return;
            }
            catch {
                this.teardown();
            }
        }
        throw new Error(`无法重新连接或启动 gy_jsdesign_mcp_bridge daemon（ws://127.0.0.1:${this.port}）。请手动运行: gy_jsdesign_mcp_bridge daemon`);
    }
    async listClients() {
        const result = await this.call(AGENT_METHOD_LIST_CLIENTS, {}, {
            timeoutMs: 10_000,
        });
        if (!Array.isArray(result))
            return [];
        return result;
    }
    async call(method, params = {}, options = {}) {
        if (!this.isOpen()) {
            await this.ensureConnected();
        }
        if (!this.isOpen()) {
            throw new Error("未连接到 gy_jsdesign_mcp_bridge daemon。请确认守护进程已在固定端口运行。");
        }
        const id = randomUUID();
        const timeoutMs = options.timeoutMs ?? 60_000;
        const req = {
            type: "agent-rpc",
            id,
            method,
            params,
            clientId: options.clientId,
        };
        const resultPromise = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`调用 ${method} 超时（${timeoutMs}ms）`));
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
        });
        this.send(req);
        return resultPromise;
    }
    onAgentResult(msg) {
        const pending = this.pending.get(msg.id);
        if (!pending)
            return;
        clearTimeout(pending.timer);
        this.pending.delete(msg.id);
        if (msg.ok) {
            pending.resolve(msg.result);
        }
        else {
            pending.reject(new Error(msg.error || "daemon 返回错误"));
        }
    }
    send(msg) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(msg));
        }
    }
}
/** Probe whether an existing listener on port speaks agent-rpc (our daemon). */
export async function probeDaemon(port = DEFAULT_WS_PORT, timeoutMs = 2_000) {
    // 探活用的临时连接关闭自动重连，否则一次失败的探测会触发一串重连
    const client = new AgentClient(port, false);
    try {
        await client.connect(timeoutMs);
        await client.call(AGENT_METHOD_LIST_CLIENTS, {}, { timeoutMs });
        client.close();
        return true;
    }
    catch {
        client.close();
        return false;
    }
}
