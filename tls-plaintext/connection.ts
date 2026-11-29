import type { Http1StartLine } from "./http1-start-line.js";
import { http2Frames, http2FramesStart, webSocketFrames, webSocketFramesStart } from "./stream-framing.js";
import type { Direction, SessionDetails, TlsLibrary } from "./tls-libraries.js";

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
    readonly #directionsSeen = new Set<Direction>();
    #isWebSocket = false;

    constructor(id: string, session: NativePointer, library: TlsLibrary) {
        this.id = id;
        this.details = library.describe(session);
        this.#session = session;
        this.#library = library;
    }

    get libraryName(): string {
        return this.#library.name;
    }

    get label(): string {
        return this.details.serverName ?? this.details.peer ?? "";
    }

    refresh(): void {
        if (!this.details.complete) {
            this.details = this.#library.describe(this.#session);
        }
    }

    record(direction: Direction, data: NativePointer, length: number, startLine: Http1StartLine | null): CustomInstrumentPlacement[] {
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

        const isFirstInDirection = !this.#directionsSeen.has(direction);
        this.#directionsSeen.add(direction);
        return this.#framesIn(data, length, startLine, isFirstInDirection);
    }

    #framesIn(
        data: NativePointer,
        length: number,
        startLine: Http1StartLine | null,
        isFirstInDirection: boolean,
    ): CustomInstrumentPlacement[] {
        if (this.#isWebSocket) {
            return [webSocketFrames(0)];
        }
        if (this.details.alpn === "h2") {
            return [http2Frames(isFirstInDirection ? http2FramesStart(data, length) : 0)];
        }
        const webSocketStart = webSocketFramesStart(startLine, data, length);
        if (webSocketStart === null) {
            return [];
        }
        this.#isWebSocket = true;
        return (webSocketStart < length) ? [webSocketFrames(webSocketStart)] : [];
    }
}
