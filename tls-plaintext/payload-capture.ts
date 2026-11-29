import type { Connection } from "./connection.js";
import type { Http1StartLine } from "./http1-start-line.js";
import type { Direction } from "./tls-libraries.js";
import type { TrafficView } from "./traffic-view.js";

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
        data: NativePointer,
        length: number,
        startLine: Http1StartLine | null,
        placements: CustomInstrumentPlacement[],
    ): void {
        if (!this.#enabled || !this.#covers(connection)) {
            return;
        }
        const bytes = data.readByteArray(Math.min(length, this.#chunkLimit))!;
        const stream = this.#streams.get(connection) ?? this.#open(connection);
        const placed = placements.filter(placement => placement.offset < bytes.byteLength);
        stream[direction](bytes, packetDetails(startLine, length, bytes), placed);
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
        const stream = this.#ctx.openStream({ label: streamLabel(connection), details: sessionFields(connection) });
        this.#streams.set(connection, stream);
        return stream;
    }
}

function streamLabel(connection: Connection): string {
    return connection.label !== "" ? connection.label : `${connection.libraryName} session ${connection.id}`;
}

function sessionFields(connection: Connection): { [field: string]: string } | undefined {
    const { serverName, peer, version, alpn, cipher } = connection.details;
    const fields = { peer: (serverName !== null) ? peer : null, protocol: version, alpn, cipher };
    const known = Object.entries(fields).filter((field): field is [string, string] => field[1] !== null);
    return (known.length !== 0) ? Object.fromEntries(known) : undefined;
}

function packetDetails(startLine: Http1StartLine | null, length: number, bytes: ArrayBuffer): { [field: string]: unknown } | undefined {
    const details = {
        ...startLineFields(startLine),
        ...(bytes.byteLength < length ? { length } : {}),
    };
    return (Object.keys(details).length !== 0) ? details : undefined;
}

function startLineFields(startLine: Http1StartLine | null): { [field: string]: unknown } {
    switch (startLine?.kind) {
        case "request":
            return { method: startLine.method, path: startLine.path };
        case "response":
            return { status: startLine.status };
        default:
            return {};
    }
}
