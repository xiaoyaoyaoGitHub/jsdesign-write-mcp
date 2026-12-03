import { WebSocket } from "ws";
import { type ClientRole } from "./schema.js";
export type BridgeClientInfo = {
    id: string;
    documentName?: string;
    pageName?: string;
    lastSeen: number;
};
export type ConnectedClient = {
    id: string;
    ws: WebSocket;
    role: ClientRole;
    documentName?: string;
    pageName?: string;
    lastSeen: number;
};
/** Shared surface used by MCP tools (in-process Bridge or remote AgentClient). */
export interface BridgeLike {
    listClients(): Promise<BridgeClientInfo[]>;
    call(method: string, params?: Record<string, unknown>, options?: {
        clientId?: string;
        timeoutMs?: number;
    }): Promise<unknown>;
}
export declare class Bridge implements BridgeLike {
    private wss;
    private clients;
    private pending;
    private port;
    private clientsChanged;
    constructor(port?: number);
    /** Notify when any WebSocket client connects or disconnects (agent + plugin). */
    onClientsChanged(handler: (count: number) => void): void;
    /** Total open sockets (including pre-hello); used for idle shutdown. */
    clientCount(): number;
    start(): Promise<number>;
    stop(): void;
    private removeClient;
    private rejectPendingForClient;
    private emitClientsChanged;
    listClients(): Promise<BridgeClientInfo[]>;
    private pluginList;
    /**
     * 等插件连上来。
     *
     * daemon 刚被拉起（空闲退出后由 MCP 进程重新 spawn）或插件正在重连时，
     * 这中间有 2 秒左右的空窗。此时直接报「插件未连接」会让用户觉得工具坏了，
     * 所以给一小段宽限期，等不到再如实报错。
     */
    private waitForPlugin;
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
    resolvePlugin(clientId?: string): {
        client: ConnectedClient | null;
        fallbackFrom?: string;
    };
    getPrimaryPlugin(clientId?: string): ConnectedClient | null;
    call(method: string, params?: Record<string, unknown>, options?: {
        clientId?: string;
        timeoutMs?: number;
    }): Promise<unknown>;
    private onMessage;
    private handleAgentRpc;
    private send;
}
