import { BlockRuntime } from "./block.js";
import { NetworkObjects, type ExistingConnections, type ReadDelivery } from "./existing-network-connections.js";
import { NetworkConnections, type ConnectionTransport } from "./network-connection.js";
import { QuicFlowStreams, type FoundStream } from "./quic-flow-streams.js";
import type { Direction, TlsLibrary, TlsTrafficObserver } from "./tls-libraries.js";

interface Route {
    session: NetworkSession;
    channel: number | undefined;
    history: LaneHistory;
}

type LaneHistory = "whole" | "joined";

interface NetworkSession {
    key: NativePointer;
    group: string | null;
    members: Map<string, NativePointer>;
    reportedLanes: Set<string>;
}

interface DeferredSend {
    connection: NativePointer;
    content: NativePointer;
    context: NativePointer;
    completion: NativePointer;
    stream: FoundStream | undefined;
    state: "in-flight" | "processed";
}

interface PendingReceive {
    connection: NativePointer;
    deliveries: Deliveries;
}

type Deliveries = ReadDelivery | "until-complete";

const receiveEntryPoints: [name: string, completionIndex: number, deliveries: Deliveries][] = [
    ["nw_connection_receive", 3, "one"],
    ["nw_connection_receive_with_context", 4, "one"],
    ["nw_connection_receive_message", 1, "one"],
    ["nw_connection_receive_message_with_context", 2, "one"],
    ["nw_connection_receive_multiple", 3, "until-complete"],
];
const sendCompletionIndex = 4;
const groupReceiveHandlerIndex = 3;

export class NetworkFrameworkTap {
    readonly #observer: TlsTrafficObserver;
    readonly #blocks = new BlockRuntime();
    readonly #connections: NetworkConnections;
    readonly #objects: NetworkObjects;
    readonly #quicStreams: QuicFlowStreams;
    readonly #library: TlsLibrary;
    readonly #idempotentCompletion: NativePointer;
    readonly #retainData: NativeFunction<void, [NativePointerValue]>;
    readonly #releaseData: NativeFunction<void, [NativePointerValue]>;
    readonly #mapData: NativeFunction<NativePointer, [NativePointerValue, NativePointerValue, NativePointerValue]>;
    readonly #listeners: InvocationListener[] = [];
    readonly #hookedCompletions = new Set<string>();
    readonly #pendingReceives = new Map<string, PendingReceive>();
    readonly #groupReceiveHandlers = new Set<string>();
    readonly #pendingSends = new Map<string, DeferredSend>();
    readonly #deferredSends = new Map<string, DeferredSend[]>();
    readonly #transports = new Map<string, ConnectionTransport>();
    readonly #sessions = new Map<string, NetworkSession>();
    readonly #groups = new Map<string, NetworkSession>();
    readonly #deallocating = new Set<string>();
    readonly #joinedConnections = new Set<string>();
    #attachment: "joining" | "joined" = "joining";

    constructor(network: Module, observer: TlsTrafficObserver) {
        this.#observer = observer;
        this.#connections = new NetworkConnections(network, this.#blocks);
        this.#objects = new NetworkObjects(this.#blocks);
        this.#quicStreams = new QuicFlowStreams(network, this.#blocks);
        this.#library = {
            name: network.name,
            webSocketPayloads: "unframed",
            describe: session => this.#connections.describe(this.#memberOf(session)),
        };
        this.#idempotentCompletion = network.getExportByName("_nw_connection_send_idempotent_content").readPointer();
        this.#retainData = new NativeFunction(Module.getGlobalExportByName("dispatch_retain"), "void", ["pointer"]);
        this.#releaseData = new NativeFunction(Module.getGlobalExportByName("dispatch_release"), "void", ["pointer"]);
        this.#mapData = new NativeFunction(Module.getGlobalExportByName("dispatch_data_create_map"), "pointer",
            ["pointer", "pointer", "pointer"]);

        this.#watchEntryPoints(network);
        this.#watchDeallocation();
        const existing = this.#objects.findExisting(object => this.#deallocating.has(object.toString()));
        this.#adopt(existing);
        this.#attachment = "joined";
        observer.onLibrary({ module: network.name, backend: "Network.framework connections", status: hookedStatus(existing) });
    }

    dispose(): void {
        for (const listener of this.#listeners) {
            listener.detach();
        }
        this.#quicStreams.dispose();
        for (const queue of this.#deferredSends.values()) {
            queue.forEach(send => this.#releaseDeferred(send));
        }
    }

    #memberOf(session: NativePointer): NativePointer {
        return this.#sessions.get(session.toString())!.members.values().next().value!;
    }

    #watchEntryPoints(network: Module): void {
        const tap = this;
        for (const [name, completionIndex, deliveries] of receiveEntryPoints) {
            this.#listeners.push(Interceptor.attach(network.getExportByName(name), {
                onEnter(args) {
                    this.completion = tap.#awaitReceive({ connection: args[0], deliveries }, args[completionIndex]);
                    args[completionIndex] = this.completion;
                },
                onLeave() {
                    tap.#blocks.release(this.completion);
                },
            }));
        }
        this.#listeners.push(Interceptor.attach(network.getExportByName("nw_connection_send"), {
            onEnter(args) {
                this.deferred = tap.#onSend(args);
            },
            onLeave() {
                tap.#onSendReturned(this.deferred);
            },
        }));
        this.#listeners.push(Interceptor.attach(network.getExportByName("nw_connection_group_set_receive_handler"), {
            onEnter(args) {
                this.handler = args[groupReceiveHandlerIndex];
                if (!this.handler.isNull()) {
                    this.handler = tap.#awaitGroupMessages(this.handler);
                    args[groupReceiveHandlerIndex] = this.handler;
                }
            },
            onLeave() {
                if (!this.handler.isNull()) {
                    tap.#blocks.release(this.handler);
                }
            },
        }));
    }

    #awaitReceive(receive: PendingReceive, completion: NativePointer): NativePointer {
        const block = this.#blocks.copy(completion);
        this.#pendingReceives.set(block.toString(), receive);
        this.#hookCompletion(block);
        return block;
    }

    #onSend(args: InvocationArguments): DeferredSend | null {
        const [connection, content, context, completion] = [args[0], args[1], args[2], args[sendCompletionIndex]];
        if (content.isNull()) {
            return null;
        }
        const lane = laneOf(connection, context);
        const queue = this.#deferredSends.get(lane);
        const route = (queue === undefined) ? this.#routeOf(connection, context) : null;
        if (this.#transports.get(connection.toString())?.kind === "multiplexed") {
            this.#quicStreams.beginSend(route?.channel);
        }
        if (route !== null) {
            this.#report(route, "sent", content);
            return null;
        }
        if (completion.equals(this.#idempotentCompletion)) {
            this.#report(this.#connectionRoute(connection, undefined, this.#historyOf(connection)), "sent", content);
            return null;
        }
        const block = this.#blocks.copy(completion);
        args[sendCompletionIndex] = block;
        const send: DeferredSend = {
            connection,
            content,
            context: this.#connections.retain(context),
            completion: block,
            stream: undefined,
            state: "in-flight",
        };
        this.#retainData(content);
        if (queue === undefined) {
            this.#deferredSends.set(lane, [send]);
        } else {
            queue.push(send);
        }
        this.#pendingSends.set(block.toString(), send);
        this.#hookCompletion(block);
        return send;
    }

    #onSendReturned(deferred: DeferredSend | null): void {
        const foundStream = this.#quicStreams.endSend();
        if (deferred !== null) {
            deferred.stream = foundStream;
            this.#blocks.release(deferred.completion);
        }
    }

    #awaitGroupMessages(handler: NativePointer): NativePointer {
        const block = this.#blocks.copy(handler);
        this.#groupReceiveHandlers.add(block.toString());
        this.#hookCompletion(block);
        return block;
    }

    #watchDeallocation(): void {
        const tap = this;
        for (const dealloc of this.#objects.deallocs) {
            this.#listeners.push(Interceptor.attach(dealloc, {
                onEnter(args) {
                    this.object = args[0];
                    tap.#onDeallocating(this.object);
                },
                onLeave() {
                    tap.#deallocating.delete(this.object.toString());
                },
            }));
        }
    }

    #onDeallocating(object: NativePointer): void {
        const key = object.toString();
        this.#deallocating.add(key);
        if (this.#joinedConnections.delete(key) && this.#joinedConnections.size === 0) {
            this.#quicStreams.forgetNumbering();
        }
        const transport = this.#transports.get(key);
        if (transport?.kind === "multiplexed") {
            this.#connections.release(transport.quic);
        }
        this.#transports.delete(key);
        for (const session of this.#sessions.values()) {
            if (session.members.delete(key) && session.members.size === 0) {
                this.#end(session);
            }
        }
    }

    #end(session: NetworkSession): void {
        this.#sessions.delete(session.key.toString());
        if (session.group !== null) {
            this.#groups.delete(session.group);
        }
        this.#observer.onFree(session.key);
    }

    #adopt({ connections, pendingReads, groups, groupHandlers }: ExistingConnections): void {
        for (const { completion, connection, delivery } of pendingReads) {
            this.#pendingReceives.set(completion.toString(), { connection, deliveries: delivery });
            this.#hookCompletion(completion);
        }
        for (const { handler } of groupHandlers) {
            this.#groupReceiveHandlers.add(handler.toString());
            this.#hookCompletion(handler);
        }
        connections.forEach(connection => this.#joinedConnections.add(connection.toString()));
        if (this.#joinedConnections.size === 0) {
            this.#quicStreams.forgetNumbering();
        }
        [...connections, ...groups].forEach(object => this.#connections.release(object));
    }

    #hookCompletion(block: NativePointer): void {
        const invoke = this.#blocks.invokeOf(block);
        const key = invoke.toString();
        if (this.#hookedCompletions.has(key)) {
            return;
        }
        this.#hookedCompletions.add(key);
        const tap = this;
        this.#listeners.push(Interceptor.attach(invoke, {
            onEnter(args) {
                tap.#onCompletion(args);
            },
        }));
    }

    #onCompletion(args: InvocationArguments): void {
        const key = args[0].toString();
        const receiving = this.#pendingReceives.get(key);
        if (receiving !== undefined) {
            this.#onReceiveCompleted(key, receiving, args);
            return;
        }
        if (this.#groupReceiveHandlers.has(key)) {
            this.#onGroupMessage(args[1], args[2]);
            return;
        }
        const send = this.#pendingSends.get(key);
        if (send !== undefined) {
            this.#pendingSends.delete(key);
            send.state = "processed";
            this.#flushDeferredSends(laneOf(send.connection, send.context));
        }
    }

    #onReceiveCompleted(key: string, { connection, deliveries }: PendingReceive, args: InvocationArguments): void {
        switch (deliveries) {
            case "one":
                this.#pendingReceives.delete(key);
                this.#onReceived(connection, args[1], args[2]);
                break;
            case "until-complete":
                if ((args[3].toInt32() & 1) === 1 || !args[4].isNull()) {
                    this.#pendingReceives.delete(key);
                }
                this.#onReceived(connection, args[1], args[2]);
                break;
            case "batch":
                this.#pendingReceives.delete(key);
                for (let index = 0; index !== args[3].toUInt32(); index++) {
                    const slot = index * Process.pointerSize;
                    this.#onReceived(connection, args[1].add(slot).readPointer(), args[2].add(slot).readPointer());
                }
                break;
        }
    }

    #onReceived(connection: NativePointer, content: NativePointer, context: NativePointer): void {
        if (content.isNull()) {
            return;
        }
        const route = this.#routeOf(connection, context) ?? this.#connectionRoute(connection, undefined, this.#historyOf(connection));
        this.#report(route, "received", content);
    }

    #onGroupMessage(content: NativePointer, context: NativePointer): void {
        const connection = this.#connections.copyConnectionOf(context);
        if (connection.isNull()) {
            return;
        }
        const stream = this.#connections.groupStreamOf(connection, context);
        const history = this.#historyOf(connection);
        const route = (stream !== null)
            ? { session: this.#joinGroup(stream.group, connection), channel: stream.streamId, history }
            : this.#routeOf(connection, context) ?? this.#connectionRoute(connection, undefined, history);
        this.#report(route, "received", content);
        this.#connections.release(connection);
    }

    #flushDeferredSends(lane: string): void {
        const queue = this.#deferredSends.get(lane)!;
        while (queue.length !== 0 && queue[0].state === "processed") {
            const send = queue.shift()!;
            const route = this.#routeOf(send.connection, send.context) ?? this.#foundStreamRoute(send);
            this.#report(route, "sent", send.content);
            this.#releaseDeferred(send);
        }
        if (queue.length === 0) {
            this.#deferredSends.delete(lane);
        }
    }

    #routeOf(connection: NativePointer, context: NativePointer): Route | null {
        const transport = this.#transportOf(connection);
        switch (transport?.kind) {
            case undefined:
                return null;
            case "unmultiplexed":
                return this.#connectionRoute(connection, undefined, this.#historyOf(connection));
            case "quic-stream": {
                const session = this.#joinGroup(transport.group, connection);
                return { session, channel: transport.streamId, history: this.#historyOf(connection) };
            }
            case "multiplexed": {
                const stream = this.#connections.quicStreamOf(context, transport.quic);
                if (stream === undefined) {
                    return null;
                }
                const isOpenedSinceStart = this.#quicStreams.isNumberedSinceStart(stream.metadata);
                return this.#connectionRoute(connection, stream.id, isOpenedSinceStart ? "whole" : this.#historyOf(connection));
            }
        }
    }

    #transportOf(connection: NativePointer): ConnectionTransport | null {
        const key = connection.toString();
        const known = this.#transports.get(key);
        if (known !== undefined) {
            return known;
        }
        const transport = this.#connections.transportOf(connection);
        if (transport !== null) {
            this.#transports.set(key, transport);
        }
        return transport;
    }

    #report(route: Route, direction: Direction, content: NativePointer): void {
        const mapping = Memory.alloc(2 * Process.pointerSize);
        const mapped = this.#mapData(content, mapping, mapping.add(Process.pointerSize));
        const length = mapping.add(Process.pointerSize).readU64().toNumber();
        if (length !== 0) {
            this.#observer.onData(route.session.key, this.#library, direction, mapping.readPointer(), length, route.channel,
                this.#laneStartOf(route, direction));
        }
        this.#releaseData(mapped);
    }

    #laneStartOf({ session, channel, history }: Route, direction: Direction): CustomInstrumentStreamLaneStart | undefined {
        const lane = `${direction}/${channel}`;
        if (session.reportedLanes.has(lane)) {
            return undefined;
        }
        session.reportedLanes.add(lane);
        return (history === "joined") ? "missed" : undefined;
    }

    #foundStreamRoute({ connection, stream }: DeferredSend): Route {
        const joined = this.#historyOf(connection) === "joined" && stream?.opening !== "during-send";
        return this.#connectionRoute(connection, stream?.id, joined ? "joined" : "whole");
    }

    #historyOf(connection: NativePointer): LaneHistory {
        if (this.#attachment === "joining") {
            this.#joinedConnections.add(connection.toString());
        }
        return this.#joinedConnections.has(connection.toString()) ? "joined" : "whole";
    }

    #connectionRoute(connection: NativePointer, channel: number | undefined, history: LaneHistory): Route {
        return { session: this.#join(connection), channel, history };
    }

    #join(connection: NativePointer): NetworkSession {
        const session = this.#sessions.get(connection.toString()) ?? this.#open(connection, null);
        session.members.set(connection.toString(), connection);
        return session;
    }

    #joinGroup(group: string, connection: NativePointer): NetworkSession {
        const session = this.#groups.get(group) ?? this.#open(Memory.alloc(Process.pointerSize), group);
        session.members.set(connection.toString(), connection);
        return session;
    }

    #open(key: NativePointer, group: string | null): NetworkSession {
        const session: NetworkSession = { key, group, members: new Map(), reportedLanes: new Set() };
        this.#sessions.set(key.toString(), session);
        if (group !== null) {
            this.#groups.set(group, session);
        }
        return session;
    }

    #releaseDeferred(send: DeferredSend): void {
        this.#releaseData(send.content);
        this.#connections.release(send.context);
    }
}

function hookedStatus({ connections, pendingReads, groupHandlers }: ExistingConnections): string {
    return `Hooked sends and receives; ${counted(connections.length, "connection")} already open, `
        + `${counted(pendingReads.length, "read")} pending, ${counted(groupHandlers.length, "connection group")} receiving`;
}

function laneOf(connection: NativePointer, context: NativePointer): string {
    return `${connection}/${context}`;
}

function counted(count: number, noun: string): string {
    return `${count} ${noun}${(count === 1) ? "" : "s"}`;
}
