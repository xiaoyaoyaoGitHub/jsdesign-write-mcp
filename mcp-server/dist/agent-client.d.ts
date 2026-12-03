import type { BridgeClientInfo, BridgeLike } from "./bridge.js";
/**
 * 以脱离方式启动 daemon。
 *
 * 注意入口必须是 `dist/index.js`（MCP 主入口），不是本文件 ——
 * 本文件被编译成 `dist/agent-client.js`，直接跑它不会进 main()。
 */
export declare function spawnDaemonDetached(port?: number): void;
/**
 * MCP stdio 进程侧：作为 agent 连接到 daemon，转发工具调用。
 *
 * daemon 在无客户端空闲 15 分钟后会自行退出（DEFAULT_IDLE_MS），而 MCP 进程
 * 往往活得比它久。因此这里必须支持「惰性自愈」：调用时若连接已断，就重连；
 * 重连不上就重新拉起 daemon。否则用户离开一会儿回来，整个 MCP 会话就废了，
 * 只能重开会话 —— 而重开会话又会带来 clientId 全变的一串连带问题。
 */
export declare class AgentClient implements BridgeLike {
    private ws;
    private pending;
    private port;
    private assignedId;
    private reconnecting;
    private closedByUser;
    private readonly autoReconnect;
    constructor(port?: number, autoReconnect?: boolean);
    get url(): string;
    private isOpen;
    /** Connect and complete agent hello handshake. */
    connect(timeoutMs?: number): Promise<void>;
    /** 用户主动关闭：之后不再自动重连。 */
    close(): void;
    private teardown;
    /**
     * 惰性自愈：连接不可用时重连，必要时重新拉起 daemon。
     * 并发调用共用同一个重连 promise，不会打出多条连接。
     */
    private ensureConnected;
    private doReconnect;
    listClients(): Promise<BridgeClientInfo[]>;
    call(method: string, params?: Record<string, unknown>, options?: {
        clientId?: string;
        timeoutMs?: number;
    }): Promise<unknown>;
    private onAgentResult;
    private send;
}
/** Probe whether an existing listener on port speaks agent-rpc (our daemon). */
export declare function probeDaemon(port?: number, timeoutMs?: number): Promise<boolean>;
