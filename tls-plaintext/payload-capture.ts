import type { Connection } from "./connection.js";
import type { Http1StartLine } from "./http1-start-line.js";
import type { StreamSwitch } from "./stream-framing.js";
import type { Direction } from "./tls-libraries.js";
import type { TrafficView } from "./traffic-view.js";

export interface Chunk {
    data: NativePointer;
    length: number;
    channel: number | undefined;
}

export class PayloadCapture {
    readonly #ctx: CustomInstrumentContext;
    readonly #view: TrafficView;
    readonly #streams = new Map<Connection, CustomInstrumentStream>();
    #enabled = true;
    #hostPattern: RegExp | null = null;
    #chunkLimit = 0;

    constructor(ctx: CustomInstrumentContext, view: TrafficView, settings: CustomInstrumentSettingMap) {
        this.#ctx = ctx;
        this.#view = view;
        this.configure(settings);
    }

    configure(settings: CustomInstrumentSettingMap): void {
        this.#enabled = settings.capturePayloads;
        this.#hostPattern = settings.hostPattern !== undefined ? new RegExp(settings.hostPattern, "i") : null;
        this.#chunkLimit = settings.chunkLimit;
    }

    take(
        connection: Connection,
        direction: Direction,
        { data, length, channel }: Chunk,
        startLine: Http1StartLine | null,
        streamSwitch: StreamSwitch | undefined,
    ): void {
        if (!this.#enabled || !this.#covers(connection)) {
            this.end(connection);
            return;
        }
        const bytes = data.readByteArray(Math.min(length, this.#chunkLimit))!;
        const stream = this.#streams.get(connection) ?? this.#open(connection);
        stream[direction](bytes, {
            details: startLineDetails(startLine),
            length,
            framing: streamSwitch?.framing,
            protocol: streamSwitch?.protocol,
            channel,
        });
        this.#view.showPayload(connection, direction, bytes);
    }

    end(connection: Connection): void {
        this.#streams.get(connection)?.close();
        this.#streams.delete(connection);
    }

    dispose(): void {
        for (const stream of this.#streams.values()) {
            stream.close();
        }
        this.#streams.clear();
    }

    #covers(connection: Connection): boolean {
        return this.#hostPattern === null || this.#hostPattern.test(connection.label);
    }

    #open(connection: Connection): CustomInstrumentStream {
        const { local, remote } = connection.details;
        const stream = this.#ctx.openStream({
            label: streamLabel(connection),
            details: sessionFields(connection),
            protocol: connection.declaredProtocol,
            local,
            remote,
        });
        this.#streams.set(connection, stream);
        return stream;
    }
}

function streamLabel(connection: Connection): string {
    return connection.label !== "" ? connection.label : `${connection.libraryName} session ${connection.id}`;
}

function sessionFields(connection: Connection): { [field: string]: string } | undefined {
    const { serverName, version, alpn, cipher } = connection.details;
    const fields = { peer: (serverName !== null) ? connection.peer : null, protocol: version, alpn, cipher };
    const known = Object.entries(fields).filter((field): field is [string, string] => field[1] !== null);
    return (known.length !== 0) ? Object.fromEntries(known) : undefined;
}

function startLineDetails(startLine: Http1StartLine | null): { [field: string]: unknown } | undefined {
    switch (startLine?.kind) {
        case "request":
            return { method: startLine.method, path: startLine.path };
        case "response":
            return { status: startLine.status };
        default:
            return undefined;
    }
}
