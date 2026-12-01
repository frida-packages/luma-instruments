import type { Connection } from "./connection.js";
import type { Http1StartLine } from "./http1-start-line.js";
import type { StreamSwitch } from "./stream-framing.js";
import type { Direction, SessionDetails } from "./tls-libraries.js";
import type { TrafficView } from "./traffic-view.js";

export interface Chunk {
    data: NativePointer;
    length: number;
    channel: number | undefined;
    start: CustomInstrumentStreamLaneStart | undefined;
}

export class PayloadCapture {
    readonly #ctx: CustomInstrumentContext;
    readonly #view: TrafficView;
    readonly #streams = new Map<Connection, OpenStream>();
    readonly #streamLanes = new Map<Connection, Set<string>>();
    readonly #seenLanes = new Map<Connection, Set<string>>();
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
        { data, length, channel, start }: Chunk,
        startLine: Http1StartLine | null,
        streamSwitch: StreamSwitch | undefined,
    ): void {
        const lane = `${direction} ${channel ?? ""}`;
        const laneSeenBefore = this.#markSeen(connection, lane);
        if (!this.#enabled || !this.#covers(connection)) {
            this.end(connection);
            return;
        }
        const bytes = data.readByteArray(Math.min(length, this.#chunkLimit))!;
        const stream = this.#streamOf(connection);
        const lanes = this.#streamLanes.get(connection)!;
        const joined = start === "missed" || (!lanes.has(lane) && laneSeenBefore);
        lanes.add(lane);
        stream[direction](bytes, {
            details: startLineDetails(startLine),
            length,
            framing: streamSwitch?.framing,
            protocol: streamSwitch?.protocol,
            channel,
            start: joined ? "missed" : undefined,
        });
        this.#view.showPayload(connection, direction, bytes);
    }

    release(connection: Connection): void {
        this.end(connection);
        this.#seenLanes.delete(connection);
    }

    end(connection: Connection): void {
        this.#streams.get(connection)?.stream.close();
        this.#streams.delete(connection);
        this.#streamLanes.delete(connection);
    }

    dispose(): void {
        for (const { stream } of this.#streams.values()) {
            stream.close();
        }
        this.#streams.clear();
        this.#streamLanes.clear();
        this.#seenLanes.clear();
    }

    #markSeen(connection: Connection, lane: string): boolean {
        let seen = this.#seenLanes.get(connection);
        if (seen === undefined) {
            seen = new Set();
            this.#seenLanes.set(connection, seen);
        }
        const before = seen.has(lane);
        seen.add(lane);
        return before;
    }

    #covers(connection: Connection): boolean {
        return this.#hostPattern === null || this.#hostPattern.test(connection.label);
    }

    #streamOf(connection: Connection): CustomInstrumentStream {
        const open = this.#streams.get(connection);
        if (open === undefined) {
            return this.#open(connection);
        }
        if (open.details !== connection.details) {
            this.#reshape(open, connection);
        }
        return open.stream;
    }

    #open(connection: Connection): CustomInstrumentStream {
        const shape = streamShape(connection);
        const stream = this.#ctx.openStream({ ...shape, protocol: connection.declaredProtocol });
        this.#streams.set(connection, { stream, details: connection.details, shape: JSON.stringify(shape) });
        this.#streamLanes.set(connection, new Set());
        return stream;
    }

    #reshape(open: OpenStream, connection: Connection): void {
        open.details = connection.details;
        const shape = streamShape(connection);
        const key = JSON.stringify(shape);
        if (key !== open.shape) {
            open.shape = key;
            open.stream.update(shape);
        }
    }
}

interface OpenStream {
    stream: CustomInstrumentStream;
    details: SessionDetails;
    shape: string;
}

function streamShape(connection: Connection): Required<CustomInstrumentStreamUpdate> {
    const { local, remote } = connection.details;
    return { label: streamLabel(connection), details: sessionFields(connection), local, remote };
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
