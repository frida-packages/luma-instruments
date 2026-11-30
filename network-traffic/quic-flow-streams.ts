import type { BlockRuntime } from "./block.js";

export interface FoundStream {
    id: number;
    opening: StreamOpening;
}

export type StreamOpening = "before-send" | "during-send";

interface StreamSend {
    knownStream: number | undefined;
    foundStream: number | undefined;
    opening: StreamOpening | undefined;
}

interface FlowStateLayout {
    owner: Module;
    streamIdOffset: number;
}

interface LayoutCandidate extends FlowStateLayout {
    flow: NativePointer;
    streamId: number;
}

interface FlowStateAccess {
    instance: NativePointer;
    flow: NativePointer;
    caller: NativePointer;
}

const firstImpossibleStreamId = uint64("0x4000000000000000");

export class QuicFlowStreams {
    readonly #accessFlowState: NativeFunction<number, [NativePointerValue, NativePointerValue, NativePointerValue]>;
    readonly #flowStateVisitor: NativePointer;
    readonly #flowStateVisits = new Map<ThreadId, (state: NativePointer) => void>();
    readonly #mallocSize = new NativeFunction(Module.getGlobalExportByName("malloc_size"), "size_t", ["pointer"]);
    readonly #sends = new Map<ThreadId, StreamSend>();
    readonly #flowStateListener: InvocationListener;
    readonly #numberedStreams = new Set<string>();
    #numberingListener: InvocationListener | null;
    #candidate: LayoutCandidate | null = null;
    #layout: FlowStateLayout | null = null;

    constructor(network: Module, blocks: BlockRuntime) {
        const accessFlowState = network.getExportByName("nw_protocol_instance_access_flow_state");
        this.#accessFlowState = new NativeFunction(accessFlowState, "bool", ["pointer", "pointer", "pointer"]);
        this.#flowStateVisitor = blocks.makeGlobal(new NativeCallback((_block, state) => {
            this.#flowStateVisits.get(Process.getCurrentThreadId())!(state);
        }, "void", ["pointer", "pointer"]));
        const streams = this;
        this.#flowStateListener = Interceptor.attach(accessFlowState, {
            onEnter(args) {
                this.access = { instance: args[0], flow: args[1], caller: this.returnAddress };
            },
            onLeave() {
                streams.#onFlowStateAccessed(this.access);
            },
        });
        this.#numberingListener = Interceptor.attach(network.getExportByName("nw_quic_stream_set_id"), {
            onEnter(args) {
                streams.#numberedStreams.add(args[0].toString());
            },
        });
    }

    beginSend(knownStream: number | undefined): void {
        this.#sends.set(Process.getCurrentThreadId(), { knownStream, foundStream: undefined, opening: undefined });
    }

    endSend(): FoundStream | undefined {
        const thread = Process.getCurrentThreadId();
        const send = this.#sends.get(thread);
        this.#sends.delete(thread);
        return (send?.foundStream !== undefined) ? { id: send.foundStream, opening: send.opening! } : undefined;
    }

    isNumberedSinceStart(stream: NativePointer): boolean {
        return this.#numberedStreams.has(stream.toString());
    }

    forgetNumbering(): void {
        this.#numberingListener?.detach();
        this.#numberingListener = null;
        this.#numberedStreams.clear();
    }

    dispose(): void {
        this.#flowStateListener.detach();
        this.forgetNumbering();
    }

    #onFlowStateAccessed(access: FlowStateAccess): void {
        const send = this.#sends.get(Process.getCurrentThreadId());
        if (send === undefined) {
            return;
        }
        const layout = this.#layout;
        if (layout === null) {
            this.#learnFrom(access, send);
        } else if (send.knownStream === undefined && isWithin(layout.owner, access.caller)) {
            const streamId = this.#streamIdIn(access, layout);
            send.opening ??= (streamId === undefined) ? "during-send" : "before-send";
            send.foundStream ??= streamId;
        }
    }

    #learnFrom(access: FlowStateAccess, { knownStream }: StreamSend): void {
        if (knownStream === undefined) {
            return;
        }
        const candidate = this.#candidate;
        if (candidate !== null && isWithin(candidate.owner, access.caller)
            && (!candidate.flow.equals(access.flow) || candidate.streamId !== knownStream)) {
            if (this.#streamIdIn(access, candidate) === knownStream) {
                this.#layout = candidate;
            } else {
                this.#candidate = null;
            }
            return;
        }
        const offset = (knownStream !== 0) ? this.#onlyOffsetHolding(access, knownStream) : null;
        if (offset !== null) {
            const owner = Process.getModuleByAddress(access.caller);
            this.#candidate = { owner, streamIdOffset: offset, flow: access.flow, streamId: knownStream };
        }
    }

    #streamIdIn(access: FlowStateAccess, layout: FlowStateLayout): number | undefined {
        let streamId: number | undefined;
        this.#visitFlowState(access, state => {
            const value = state.add(layout.streamIdOffset).readU64();
            streamId = (value.compare(firstImpossibleStreamId) < 0) ? value.toNumber() : undefined;
        });
        return streamId;
    }

    #onlyOffsetHolding(access: FlowStateAccess, streamId: number): number | null {
        const wanted = uint64(streamId);
        const offsets: number[] = [];
        this.#visitFlowState(access, (state, size) => {
            for (let offset = 0; offset + 8 <= size; offset += 8) {
                if (state.add(offset).readU64().equals(wanted)) {
                    offsets.push(offset);
                }
            }
        });
        return (offsets.length === 1) ? offsets[0] : null;
    }

    #visitFlowState(access: FlowStateAccess, visit: (state: NativePointer, size: number) => void): void {
        const thread = Process.getCurrentThreadId();
        this.#flowStateVisits.set(thread, state => visit(state, this.#mallocSize(state).toNumber()));
        this.#accessFlowState(access.instance, access.flow, this.#flowStateVisitor);
        this.#flowStateVisits.delete(thread);
    }
}

function isWithin(module: Module, address: NativePointer): boolean {
    return address.compare(module.base) >= 0 && address.compare(module.base.add(module.size)) < 0;
}
