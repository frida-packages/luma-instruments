import type { ConnectionOpening } from "./connection.js";
import { findStrings, FunctionTables, placeUnlessUnrecognized, UnrecognizedCode, type Placement } from "./code-recognition.js";
import type { ExecutableImage, FunctionExtent, FunctionTable } from "./executable-image.js";
import type { MachineCode } from "./machine-code.js";
import type { Direction, SessionDetails, TlsLibrary, TlsTrafficObserver } from "./tls-libraries.js";

export type ChromiumQuicLocation = { kind: "absent" } | Placement<ChromiumQuicEntryPoints>;

export interface ChromiumQuicEntryPoints {
    processFrames: NativePointer;
    deliverStreamFrame: NativePointer;
    appendStreamFrame: NativePointer;
}

export function locateChromiumQuic(image: ExecutableImage, tables: FunctionTables | null): ChromiumQuicLocation {
    const anchors = {
        readStreamFrame: findStrings(image, "Stream data length is too large."),
        deliverStreamFrame: findStrings(image, "Unencrypted stream data seen."),
        appendStreamFrame: findStrings(image, "Writing stream id failed."),
    };
    if (Object.values(anchors).every(found => found.length === 0)) {
        return { kind: "absent" };
    }
    if (tables === null) {
        return { kind: "unplaced", reason: "no table of its functions" };
    }
    return tables.place(table => placeUnlessUnrecognized(() => identifyEntryPoints(tables.machineCode, image.code, table, anchors)));
}

interface Anchors {
    readStreamFrame: NativePointer[];
    deliverStreamFrame: NativePointer[];
    appendStreamFrame: NativePointer[];
}

function identifyEntryPoints(machineCode: MachineCode, code: MemoryRange[], table: FunctionTable, anchors: Anchors): ChromiumQuicEntryPoints {
    const referring = (name: string, strings: NativePointer[]) => onlyFunction(name, strings
        .flatMap(string => machineCode.findReferencesTo(code, string))
        .map(site => table.functionContaining(site)));

    const readStreamFrame = referring("ProcessIetfStreamFrame", anchors.readStreamFrame);
    const deliverStreamFrame = referring("QuicConnection::OnStreamFrame", anchors.deliverStreamFrame);
    const appendStreamFrame = referring("AppendIetfStreamFrame", anchors.appendStreamFrame);

    const delivers = (f: FunctionExtent) => machineCode.callees(f).some(callee => callee.equals(deliverStreamFrame.start));
    const processFrames = delivers(readStreamFrame)
        ? readStreamFrame
        : processingCaller(machineCode.findCallsTo(code, readStreamFrame.start)
            .map(site => table.functionContaining(site))
            .filter(caller => caller !== null), delivers);

    return {
        processFrames: processFrames.start,
        deliverStreamFrame: deliverStreamFrame.start,
        appendStreamFrame: appendStreamFrame.start,
    };
}

function processingCaller(callers: FunctionExtent[], delivers: (f: FunctionExtent) => boolean): FunctionExtent {
    const delivering = callers.filter(delivers);
    return onlyFunction("ProcessIetfFrameData", (delivering.length !== 0) ? delivering : callers);
}

function onlyFunction(name: string, extents: (FunctionExtent | null)[]): FunctionExtent {
    const distinct = new Map(extents.filter(extent => extent !== null).map(extent => [extent.start.toString(), extent]));
    if (distinct.size !== 1) {
        throw new UnrecognizedCode(`${distinct.size} candidates for ${name}`);
    }
    return [...distinct.values()][0];
}

export type HostNameOf = (session: NativePointer) => string | null;

export class ChromiumQuicStreams {
    readonly #observer: TlsTrafficObserver;
    readonly #library: TlsLibrary;
    readonly #hostNameOf: HostNameOf;
    readonly #framers = new Map<ThreadId, NativePointer>();
    readonly #orders = new Map<string, StreamOrder>();
    readonly #handshakes = new HandshakeOwnership();

    constructor(module: Module, observer: TlsTrafficObserver, hostNameOf: HostNameOf) {
        this.#observer = observer;
        this.#hostNameOf = hostNameOf;
        this.#library = {
            name: module.name,
            webSocketPayloads: "unframed",
            describe: framer => this.#describe(framer),
        };
    }

    claimsHandshake(threadId: ThreadId, session: NativePointer): boolean {
        const framer = this.#framers.get(threadId);
        if (framer !== undefined) {
            this.#handshakes.link(framer.toString(), session);
        }
        return this.#handshakes.owns(session);
    }

    get processFrames(): ScriptInvocationListenerCallbacks {
        const streams = this;
        return {
            onEnter(args) {
                streams.#framers.set(this.threadId, args[0]);
                const level = args[3].toInt32() & 0xff;
                if (level === initialEncryptionLevel) {
                    streams.#restartIfCarried(args[0]);
                }
                if (level !== forwardSecureEncryptionLevel) {
                    streams.#seeOpening(args[0]);
                }
            },
            onLeave() {
                streams.#framers.delete(this.threadId);
            },
        };
    }

    get deliverStreamFrame(): ScriptInvocationListenerCallbacks {
        const streams = this;
        return {
            onEnter(args) {
                const framer = streams.#framers.get(this.threadId);
                if (framer !== undefined) {
                    const frame = StreamFrame.at(args[1]);
                    streams.#take(framer, "received", frame, frame.data);
                }
            },
        };
    }

    get appendStreamFrame(): ScriptInvocationListenerCallbacks {
        const streams = this;
        return {
            onEnter(args) {
                this.framer = args[0];
                this.frame = StreamFrame.at(args[1]);
                this.writer = args[3];
                this.writerBefore = writerWords(args[3]);
            },
            onLeave(retval) {
                const frame: StreamFrame = this.frame;
                if ((retval.toInt32() & 0xff) === 0 || frame.length === 0) {
                    return;
                }
                const end = writtenEnd(this.writer, this.writerBefore);
                if (end !== null) {
                    streams.#take(this.framer, "sent", frame, end.sub(frame.length));
                }
            },
        };
    }

    #describe(framer: NativePointer): SessionDetails {
        const session = this.#handshakes.sessionOf(framer.toString());
        const serverName = (session !== null) ? this.#hostNameOf(session) : null;
        return { ...quicSessionDetails, serverName, complete: serverName !== null };
    }

    #restartIfCarried(framer: NativePointer): void {
        const key = framer.toString();
        if (this.#orders.has(key)) {
            this.#orders.delete(key);
            this.#handshakes.forget(key);
            this.#observer.onFree(framer);
        }
    }

    #seeOpening(framer: NativePointer): void {
        const key = framer.toString();
        if (!this.#orders.has(key)) {
            this.#orders.set(key, new StreamOrder("seen"));
        }
    }

    #take(framer: NativePointer, direction: Direction, frame: StreamFrame, data: NativePointer): void {
        const key = framer.toString();
        let order = this.#orders.get(key);
        if (order === undefined) {
            order = new StreamOrder("missed");
            this.#orders.set(key, order);
        }
        for (const piece of order.accept(direction, frame, data)) {
            this.#observer.onData(framer, this.#library, direction, piece.data, piece.length, frame.streamId, piece.start);
        }
    }
}

const quicSessionDetails: SessionDetails = {
    serverName: null,
    version: "QUIC",
    cipher: null,
    alpn: "h3",
    local: null,
    remote: null,
    complete: true,
};

class HandshakeOwnership {
    readonly #sessions = new Map<string, NativePointer | null>();
    readonly #owners = new Map<string, string | null>();

    link(framer: string, session: NativePointer): void {
        const key = session.toString();
        const knownSession = this.#sessions.get(framer);
        const knownOwner = this.#owners.get(key);
        const sessionConflicts = knownSession !== undefined && (knownSession === null || !knownSession.equals(session));
        const ownerConflicts = knownOwner !== undefined && knownOwner !== framer;
        if (sessionConflicts || ownerConflicts) {
            this.#sessions.set(framer, null);
            this.#owners.set(key, null);
            if (knownOwner !== undefined && knownOwner !== null) {
                this.#sessions.set(knownOwner, null);
            }
            return;
        }
        this.#sessions.set(framer, session);
        this.#owners.set(key, framer);
    }

    owns(session: NativePointer): boolean {
        return this.#owners.has(session.toString());
    }

    sessionOf(framer: string): NativePointer | null {
        return this.#sessions.get(framer) ?? null;
    }

    forget(framer: string): void {
        const session = this.#sessions.get(framer);
        this.#sessions.delete(framer);
        if (session !== undefined && session !== null) {
            this.#owners.delete(session.toString());
        }
    }
}

const initialEncryptionLevel = 0;
const forwardSecureEncryptionLevel = 3;

const streamFrameLayout = { length: 2, streamId: 4, data: 8, offset: 16 };

class StreamFrame {
    readonly streamId: number;
    readonly offset: number;
    readonly length: number;
    readonly data: NativePointer;

    static at(frame: NativePointer): StreamFrame {
        return new StreamFrame(
            frame.add(streamFrameLayout.streamId).readU32(),
            frame.add(streamFrameLayout.offset).readU64().toNumber(),
            frame.add(streamFrameLayout.length).readU16(),
            frame.add(streamFrameLayout.data).readPointer(),
        );
    }

    constructor(streamId: number, offset: number, length: number, data: NativePointer) {
        this.streamId = streamId;
        this.offset = offset;
        this.length = length;
        this.data = data;
    }
}

const writerWordCount = 5;

function writerWords(writer: NativePointer): UInt64[] {
    return Array.from({ length: writerWordCount }, (_, i) => writer.add(i * 8).readU64());
}

function writtenEnd(writer: NativePointer, before: UInt64[]): NativePointer | null {
    const after = writerWords(writer);
    const changed = after.flatMap((word, i) => word.equals(before[i]) ? [] : [i]);
    if (changed.length !== 1 || changed[0] < 2) {
        return null;
    }
    const lengthIndex = changed[0];
    return ptr(after[lengthIndex - 2].toString()).add(after[lengthIndex].toNumber());
}

interface Piece {
    data: NativePointer;
    length: number;
    start?: CustomInstrumentStreamLaneStart;
}

class StreamOrder {
    readonly #opening: ConnectionOpening;
    readonly #next = new Map<string, number>();
    readonly #held = new Map<string, Map<number, ArrayBuffer>>();
    readonly #streamsOpenedBefore = new Set<number>();
    readonly #streamsOpenedSince = new Set<number>();
    readonly #firstStreamsOpenedSince = new Map<number, number>();

    constructor(opening: ConnectionOpening) {
        this.#opening = opening;
    }

    accept(direction: Direction, frame: StreamFrame, data: NativePointer): Piece[] {
        const key = streamKey(direction, frame.streamId);
        const known = this.#next.get(key);
        const openedBefore = this.#wasOpenedBefore(frame);
        const next = known ?? (openedBefore ? frame.offset : 0);
        const end = frame.offset + frame.length;
        if (end <= next) {
            return [];
        }
        if (frame.offset > next) {
            this.#hold(key, frame.offset, data.readByteArray(frame.length)!);
            return [];
        }
        const skipped = next - frame.offset;
        this.#next.set(key, end);
        const start = (known === undefined && openedBefore && frame.offset !== 0) ? "missed" : undefined;
        return [{ data: data.add(skipped), length: frame.length - skipped, start }, ...this.#release(key)];
    }

    #wasOpenedBefore({ streamId, offset }: StreamFrame): boolean {
        if (this.#opening === "seen" || this.#streamsOpenedSince.has(streamId)) {
            return false;
        }
        if (this.#streamsOpenedBefore.has(streamId)) {
            return true;
        }
        const type = streamId & streamTypeMask;
        const firstSince = this.#firstStreamsOpenedSince.get(type);
        const openedBefore = offset !== 0 && (firstSince === undefined || streamId < firstSince);
        if (openedBefore) {
            this.#streamsOpenedBefore.add(streamId);
        } else {
            this.#streamsOpenedSince.add(streamId);
            this.#firstStreamsOpenedSince.set(type, Math.min(firstSince ?? streamId, streamId));
        }
        return openedBefore;
    }

    #hold(key: string, offset: number, bytes: ArrayBuffer): void {
        let held = this.#held.get(key);
        if (held === undefined) {
            held = new Map();
            this.#held.set(key, held);
        }
        held.set(offset, bytes);
    }

    #release(key: string): Piece[] {
        const held = this.#held.get(key);
        const pieces: Piece[] = [];
        while (held !== undefined && held.size !== 0) {
            const next = this.#next.get(key)!;
            const contiguous = [...held.keys()].find(offset => offset <= next);
            if (contiguous === undefined) {
                break;
            }
            const bytes = held.get(contiguous)!;
            held.delete(contiguous);
            const end = contiguous + bytes.byteLength;
            if (end > next) {
                const copy = Memory.alloc(end - next);
                copy.writeByteArray(bytes.slice(next - contiguous));
                pieces.push({ data: copy, length: end - next });
                this.#next.set(key, end);
            }
        }
        return pieces;
    }
}

function streamKey(direction: Direction, streamId: number): string {
    return `${direction} ${streamId}`;
}

const streamTypeMask = 0x3;
