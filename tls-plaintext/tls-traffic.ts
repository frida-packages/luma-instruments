import { Connection } from "./connection.js";
import { readHttp1StartLine } from "./http1-start-line.js";
import type { PayloadCapture } from "./payload-capture.js";
import type { Direction, LibraryReport, TlsLibrary, TlsTrafficObserver } from "./tls-libraries.js";
import type { TrafficView } from "./traffic-view.js";

export class TlsTraffic implements TlsTrafficObserver {
    readonly #view: TrafficView;
    readonly #capture: PayloadCapture;
    readonly #connections = new Map<string, Connection>();
    #nextConnectionId = 1;

    constructor(view: TrafficView, capture: PayloadCapture) {
        this.#view = view;
        this.#capture = capture;
    }

    onHandshake(session: NativePointer, library: TlsLibrary): void {
        this.#view.showConnection(this.#connectionFor(session, library));
    }

    onData(session: NativePointer, library: TlsLibrary, direction: Direction, data: NativePointer, length: number, channel?: number): void {
        const connection = this.#connectionFor(session, library);
        const startLine = readHttp1StartLine(direction, data, length);
        const streamSwitch = connection.record(direction, data, length, startLine);
        this.#capture.take(connection, direction, { data, length, channel }, startLine, streamSwitch);
        this.#view.count(connection, direction, length);
    }

    onFree(session: NativePointer): void {
        const key = session.toString();
        const connection = this.#connections.get(key);
        if (connection === undefined) {
            return;
        }
        this.#connections.delete(key);
        this.#capture.end(connection);
    }

    onLibrary(report: LibraryReport): void {
        this.#view.showLibrary(report);
    }

    #connectionFor(session: NativePointer, library: TlsLibrary): Connection {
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
        const connection = new Connection(String(this.#nextConnectionId++), session, library, details);
        this.#connections.set(key, connection);
        return connection;
    }
}
