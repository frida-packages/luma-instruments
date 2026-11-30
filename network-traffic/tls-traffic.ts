import { Connection, type ConnectionOpening } from "./connection.js";
import { readHttp1StartLine } from "./http1-start-line.js";
import type { PayloadCapture } from "./payload-capture.js";
import type { Direction, LibraryReport, TlsLibrary, TlsTrafficObserver } from "./tls-libraries.js";
import type { TrafficView } from "./traffic-view.js";

export class TlsTraffic implements TlsTrafficObserver {
    readonly #view: TrafficView;
    readonly #capture: PayloadCapture;
    readonly #connections = new Map<string, Connection>();
    readonly #trackedLibraries = new Set<TlsLibrary>();
    readonly #createdSessions = new Set<string>();
    #nextConnectionId = 1;

    constructor(view: TrafficView, capture: PayloadCapture) {
        this.#view = view;
        this.#capture = capture;
    }

    onSessionsTracked(library: TlsLibrary): void {
        this.#trackedLibraries.add(library);
    }

    onCreate(session: NativePointer): void {
        this.onFree(session);
        this.#createdSessions.add(session.toString());
    }

    onHandshake(session: NativePointer, library: TlsLibrary): void {
        this.#view.showConnection(this.#connectionFor(session, library, "handshake"));
    }

    onData(
        session: NativePointer,
        library: TlsLibrary,
        direction: Direction,
        data: NativePointer,
        length: number,
        channel?: number,
        start?: CustomInstrumentStreamLaneStart,
    ): void {
        const connection = this.#connectionFor(session, library, "data");
        const startLine = readHttp1StartLine(direction, data, length);
        const laneStart = start ?? connection.laneStart(direction);
        const streamSwitch = connection.record(direction, data, length, startLine);
        this.#capture.take(connection, direction, { data, length, channel, start: laneStart }, startLine, streamSwitch);
        this.#view.count(connection, direction, length);
    }

    onFree(session: NativePointer): void {
        const key = session.toString();
        const connection = this.#connections.get(key);
        if (connection === undefined) {
            return;
        }
        this.#connections.delete(key);
        this.#capture.release(connection);
    }

    onLibrary(report: LibraryReport): void {
        this.#view.showLibrary(report);
    }

    #connectionFor(session: NativePointer, library: TlsLibrary, evidence: SessionEvidence): Connection {
        const key = session.toString();
        const known = this.#connections.get(key);
        if (known !== undefined) {
            known.refresh();
            return known;
        }
        const details = library.describe(session);
        const describedMeanwhile = this.#connections.get(key);
        if (describedMeanwhile !== undefined) {
            return describedMeanwhile;
        }
        const connection = new Connection(String(this.#nextConnectionId++), session, library, details, this.#openingOf(key, library, evidence));
        this.#connections.set(key, connection);
        return connection;
    }

    #openingOf(key: string, library: TlsLibrary, evidence: SessionEvidence): ConnectionOpening {
        const created = this.#createdSessions.delete(key);
        if (created || evidence === "handshake") {
            return "seen";
        }
        return this.#trackedLibraries.has(library) ? "missed" : "unknown";
    }
}

type SessionEvidence = "handshake" | "data";
