import { blocks } from "./block.js";
import { type ExistingTraffic, findExistingTraffic } from "./existing-traffic.js";
import { ANONYMOUS_SERVICE, connectionName, isOfType, xpc, xpcEntryPoints, xpcTypes } from "./xpc.js";
import { xpcLayout } from "./xpc-layout.js";

export type Direction = "sent" | "received";
export type Kind = "message" | "request" | "reply" | "error" | "peer";

export interface Capture {
    seq: number;
    direction: Direction;
    kind: Kind;
    service: string;
    connection: NativePointer;
    pid: number;
    object: NativePointer;
    time: number;
    reply?: ReplyLink;
    backtrace?: NativePointer[];
}

export interface ReplyLink {
    to: number;
    latencyMs: number;
}

export interface CapturePolicy {
    readonly backtraces: boolean;
    wants(service: string): boolean;
}

interface OutstandingRequest {
    seq: number;
    service: string;
    connection: NativePointer;
    issuedAt: number;
}

interface HandledConnection {
    service: string;
    connection: NativePointer;
}

type UndeliveredCapture = Omit<Capture, "seq">;

type HandlerRole = "event" | "reply";

const REMEMBERED_CONNECTIONS = 4096;
const CLOCK_UPTIME_RAW = 8;

const uptimeNanoseconds = new NativeFunction(Module.getGlobalExportByName("clock_gettime_nsec_np"), "uint64", ["int"]);

export class XpcTap {
    readonly #policy: CapturePolicy;
    readonly #sink: (capture: Capture) => void;
    readonly #listeners: InvocationListener[] = [];
    readonly #hookedInvokes = new Set<string>();
    readonly #handlerConnections = new Map<string, HandledConnection>();
    readonly #peerServices = new Map<string, string>();
    readonly #pendingReplies = new Map<string, OutstandingRequest>();
    #nextSeq = 1;

    constructor(policy: CapturePolicy, sink: (capture: Capture) => void) {
        this.#policy = policy;
        this.#sink = sink;
    }

    start(): ExistingTraffic | Error {
        const layout = attempt(xpcLayout);
        this.#watchEntryPoints();
        if (layout instanceof Error) {
            return layout;
        }
        return attempt(() => this.#adoptExistingTraffic(findExistingTraffic(layout)));
    }

    stop(): void {
        for (const listener of this.#listeners) {
            listener.detach();
        }
        this.#listeners.length = 0;
    }

    #watchEntryPoints(): void {
        const tap = this;
        this.#listeners.push(
            Interceptor.attach(xpcEntryPoints.sendMessage, {
                onEnter(args) {
                    tap.#recordSent(args[0], args[1], "message", this.context);
                }
            }),
            Interceptor.attach(xpcEntryPoints.sendMessageWithReply, {
                onEnter(args) {
                    this.handler = tap.#watchAsyncRequest(args, this.context);
                },
                onLeave() {
                    if (this.handler !== null) {
                        blocks.release(this.handler);
                    }
                }
            }),
            Interceptor.attach(xpcEntryPoints.sendMessageWithReplySync, {
                onEnter(args) {
                    this.connection = args[0];
                    this.request = tap.#recordSent(args[0], args[1], "request", this.context);
                },
                onLeave(reply) {
                    if (this.request !== null) {
                        tap.#recordReply(this.request, this.connection, reply);
                    }
                }
            }),
            Interceptor.attach(xpcEntryPoints.setEventHandler, {
                onEnter(args) {
                    this.handler = tap.#adoptEventHandler(args);
                },
                onLeave() {
                    blocks.release(this.handler);
                }
            }),
        );
    }

    #recordSent(connection: NativePointer, message: NativePointer, kind: Kind, context: CpuContext): OutstandingRequest | null {
        const service = this.#serviceOf(connection);
        if (!this.#policy.wants(service)) {
            return null;
        }
        const capture = this.#capture("sent", kind, service, connection, xpc.connectionGetPid(connection), message);
        if (this.#policy.backtraces) {
            capture.backtrace = Thread.backtrace(context, Backtracer.ACCURATE);
        }
        const { seq } = this.#deliver(capture);
        return (kind === "request") ? { seq, service, connection, issuedAt: uptimeNanoseconds(CLOCK_UPTIME_RAW).toNumber() } : null;
    }

    #watchAsyncRequest(args: InvocationArguments, context: CpuContext): NativePointer | null {
        const request = this.#recordSent(args[0], args[1], "request", context);
        if (request === null) {
            return null;
        }
        const handler = blocks.copy(args[3]);
        args[3] = handler;
        this.#pendingReplies.set(handler.toString(), request);
        this.#hookHandler(blocks.invokeOf(handler), "reply");
        return handler;
    }

    #recordReply(request: OutstandingRequest, connection: NativePointer, reply: NativePointer): void {
        const kind = isOfType(reply, xpcTypes.error) ? "error" : "reply";
        const pid = connection.isNull() ? 0 : xpc.connectionGetPid(connection);
        const capture = this.#capture("received", kind, request.service, request.connection, pid, reply);
        capture.reply = { to: request.seq, latencyMs: (uptimeNanoseconds(CLOCK_UPTIME_RAW).toNumber() - request.issuedAt) / 1e6 };
        this.#deliver(capture);
    }

    #adoptEventHandler(args: InvocationArguments): NativePointer {
        const handler = blocks.copy(args[1]);
        args[1] = handler;
        remember(this.#handlerConnections, handler.toString(), { service: this.#serviceOf(args[0]), connection: args[0] });
        this.#hookHandler(blocks.invokeOf(handler), "event");
        return handler;
    }

    #adoptExistingTraffic(existing: ExistingTraffic): ExistingTraffic {
        const { connections, pendingReplies } = existing;
        for (const { connection, service, isPeer, eventHandler } of connections) {
            if (isPeer) {
                remember(this.#peerServices, connection.toString(), service);
            }
            if (eventHandler !== null) {
                remember(this.#handlerConnections, eventHandler.block.toString(), { service, connection });
                this.#hookHandler(eventHandler.invoke, "event");
            }
        }
        for (const { invoke } of pendingReplies) {
            this.#hookHandler(invoke, "reply");
        }
        return existing;
    }

    #hookHandler(invoke: NativePointer, role: HandlerRole): void {
        const key = invoke.toString();
        if (this.#hookedInvokes.has(key)) {
            return;
        }
        this.#hookedInvokes.add(key);
        const tap = this;
        this.#listeners.push(Interceptor.attach(invoke, {
            onEnter(args) {
                tap.#onHandlerInvoked(args[0], args[1], role);
            }
        }));
    }

    #onHandlerInvoked(handler: NativePointer, object: NativePointer, role: HandlerRole): void {
        const key = handler.toString();
        const request = this.#pendingReplies.get(key);
        if (request !== undefined) {
            this.#pendingReplies.delete(key);
            this.#recordReply(request, remoteConnectionOf(object), object);
            return;
        }
        const handled = this.#handlerConnections.get(key);
        if (handled !== undefined) {
            this.#recordEvent(handled, object);
            return;
        }
        this.#recordDeliveryToUnseenHandler(object, role);
    }

    #recordEvent(handled: HandledConnection, event: NativePointer): void {
        if (isOfType(event, xpcTypes.connection)) {
            remember(this.#peerServices, event.toString(), handled.service);
            this.#recordReceived("peer", handled.service, event, xpc.connectionGetPid(event), event);
        } else if (isOfType(event, xpcTypes.error)) {
            this.#recordReceived("error", handled.service, handled.connection, 0, event);
        } else {
            const remote = remoteConnectionOf(event);
            if (remote.isNull()) {
                this.#recordReceived("message", handled.service, handled.connection, 0, event);
            } else {
                const service = connectionName(remote) ?? handled.service;
                this.#recordReceived("message", service, remote, xpc.connectionGetPid(remote), event);
            }
        }
    }

    #recordDeliveryToUnseenHandler(object: NativePointer, role: HandlerRole): void {
        const remote = remoteConnectionOf(object);
        if (remote.isNull()) {
            return;
        }
        this.#recordReceived((role === "reply") ? "reply" : "message", this.#serviceOf(remote), remote, xpc.connectionGetPid(remote), object);
    }

    #recordReceived(kind: Kind, service: string, connection: NativePointer, pid: number, object: NativePointer): void {
        if (this.#policy.wants(service)) {
            this.#deliver(this.#capture("received", kind, service, connection, pid, object));
        }
    }

    #capture(
        direction: Direction,
        kind: Kind,
        service: string,
        connection: NativePointer,
        pid: number,
        object: NativePointer,
    ): UndeliveredCapture {
        return {
            direction,
            kind,
            service,
            connection,
            pid,
            object: xpc.retain(object),
            time: Date.now(),
        };
    }

    #deliver(capture: UndeliveredCapture): Capture {
        const delivered = { seq: this.#nextSeq++, ...capture };
        this.#sink(delivered);
        return delivered;
    }

    #serviceOf(connection: NativePointer): string {
        return connectionName(connection) ?? this.#peerServices.get(connection.toString()) ?? ANONYMOUS_SERVICE;
    }
}

function attempt<T>(operation: () => T): T | Error {
    try {
        return operation();
    } catch (error) {
        return error as Error;
    }
}

function remoteConnectionOf(object: NativePointer): NativePointer {
    return isOfType(object, xpcTypes.dictionary) ? xpc.dictionaryGetRemoteConnection(object) : NULL;
}

function remember<T>(map: Map<string, T>, key: string, value: T): void {
    map.delete(key);
    map.set(key, value);
    if (map.size > REMEMBERED_CONNECTIONS) {
        map.delete(map.keys().next().value!);
    }
}
