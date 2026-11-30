import type { Http1StartLine } from "./http1-start-line.js";
import { http2Framing, startsWithHttp2Preface, webSocketFraming, webSocketFramesStart, type StreamSwitch } from "./stream-framing.js";
import type { Direction, SessionDetails, TlsLibrary } from "./tls-libraries.js";

export type ConnectionOpening = "seen" | "missed" | "unknown";

export class Connection {
    readonly id: string;
    details: SessionDetails;
    sent = 0;
    received = 0;
    request: string | null = null;
    status: number | null = null;
    lastActive = Date.now();

    readonly #session: NativePointer;
    readonly #library: TlsLibrary;
    readonly #framedDirections = new Set<Direction>();
    readonly #lanesJoinedMidway: Set<Direction>;
    #isWebSocket = false;
    #sentHttp2Preface = false;

    constructor(id: string, session: NativePointer, library: TlsLibrary, details: SessionDetails, opening: ConnectionOpening) {
        this.id = id;
        this.details = details;
        this.#session = session;
        this.#library = library;
        this.#lanesJoinedMidway = new Set((opening === "missed") ? ["sent", "received"] : []);
    }

    get libraryName(): string {
        return this.#library.name;
    }

    get label(): string {
        return this.details.serverName ?? this.peer ?? "";
    }

    get peer(): string | null {
        const { remote } = this.details;
        return (remote !== null) ? endpointText(remote) : null;
    }

    refresh(): void {
        if (!this.details.complete) {
            this.details = this.#library.describe(this.#session);
        }
    }

    get declaredProtocol(): CustomInstrumentStreamProtocol | undefined {
        switch (this.details.alpn) {
            case "h2":
                return "h2";
            case "http/1.1":
                return "http/1.1";
            case "h3":
                return "h3";
            default:
                return undefined;
        }
    }

    laneStart(direction: Direction): CustomInstrumentStreamLaneStart | undefined {
        return this.#lanesJoinedMidway.delete(direction) ? "missed" : undefined;
    }

    record(direction: Direction, data: NativePointer, length: number, startLine: Http1StartLine | null): StreamSwitch | undefined {
        if (direction === "sent") {
            this.sent += length;
        } else {
            this.received += length;
        }
        this.lastActive = Date.now();

        switch (startLine?.kind) {
            case "request":
                this.request = `${startLine.method} ${startLine.path}`;
                this.status = null;
                break;
            case "response":
                this.status = startLine.status;
                break;
        }

        if (this.#framedDirections.has(direction)) {
            return undefined;
        }
        const streamSwitch = this.#switchFrom(direction, data, length, startLine);
        if (streamSwitch !== undefined) {
            this.#framedDirections.add(direction);
        }
        return streamSwitch;
    }

    #switchFrom(direction: Direction, data: NativePointer, length: number, startLine: Http1StartLine | null): StreamSwitch | undefined {
        if (direction === "sent" && startsWithHttp2Preface(data, length)) {
            this.#sentHttp2Preface = true;
        }
        if (this.details.alpn === "h2" || this.#sentHttp2Preface) {
            const framing = http2Framing(data, length);
            return (framing !== null) ? { framing } : undefined;
        }
        if (this.#library.webSocketPayloads === "unframed") {
            return undefined;
        }
        if (this.#isWebSocket) {
            return { framing: webSocketFraming(0), protocol: "websocket" };
        }
        const webSocketStart = webSocketFramesStart(startLine, data, length);
        if (webSocketStart === null) {
            return undefined;
        }
        this.#isWebSocket = true;
        return { framing: webSocketFraming(webSocketStart), protocol: "websocket" };
    }
}

function endpointText(endpoint: SocketEndpointAddress): string {
    if ("path" in endpoint) {
        return endpoint.path;
    }
    const ip = endpoint.ip.replace(/^::ffff:/, "");
    return ip.includes(":") ? `[${ip}]:${endpoint.port}` : `${ip}:${endpoint.port}`;
}
