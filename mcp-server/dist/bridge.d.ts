import { WebSocket } from "ws";
import { type ClientRole } from "./schema.js";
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
    /**
     * 当前默认文档的稳定标识。
     *
     * 不能存 clientId —— 它是连接级临时 id，插件重连就换。这里存的是
     * `id:<jsDesign.root.id>`（首选，跨重连稳定）或 `name:<文档名>`（旧插件兜底）。
     * 持久化到磁盘，daemon 空闲退出重启后默认文档不丢。
     */
    private pinnedKey;
    /** 默认文档的展示名，仅用于离线时给出可读提示（不参与匹配）。 */
    private pinnedName;
    private pinWarned;
    constructor(port?: number);
    private loadPin;
    private savePin;
    /** 文档身份：优先即时设计的 root.id，旧插件没有则退化为文档名。 */
    private docKey;
    /** 把某个连接设为默认文档（值没变就不写盘）。 */
    private pin;
    /**
     * 连接是否就是当前默认文档。
     *
     * 兼容旧 pin：升级前插件不上报 documentId，pin 里存的是 `name:<文档名>`；
     * 升级后同一个文档的 key 变成 `id:<root.id>`，直接比字符串会认不回来。
     */
    private matchesPin;
    /** 当前默认文档的展示名（用于提示与 get_connection_status）。 */
    private pinnedLabel;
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
    /** 等默认文档重连回来（面板切后台会短暂断开，不要立刻判定它已关闭）。 */
    private waitForPinned;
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
    private resolveTarget;
    call(method: string, params?: Record<string, unknown>, options?: {
        clientId?: string;
        timeoutMs?: number;
    }): Promise<unknown>;
    private onMessage;
    private handleAgentRpc;
    private send;
}
