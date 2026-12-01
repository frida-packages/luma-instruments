import type { BlockRuntime } from "./block.js";

export interface ExistingConnections {
    connections: NativePointer[];
    pendingReads: PendingRead[];
    groups: NativePointer[];
    groupHandlers: GroupHandler[];
}

export interface PendingRead {
    completion: NativePointer;
    connection: NativePointer;
    delivery: ReadDelivery;
}

export type ReadDelivery = "one" | "batch";

export interface GroupHandler {
    handler: NativePointer;
    group: NativePointer;
}

type Retain = NativeFunction<number, [NativePointerValue, NativePointerValue]>;

const OBJECT_ALIGNMENT_MASK = 15;
const receiveCompletionSignature = blockSignature(objectOf("OS_dispatch_data"), objectOf("OS_nw_content_context"), "B",
    objectOf("OS_nw_error"));
const batchCompletionSignature = blockSignature("\\^@", "\\^@", "I", objectOf("OS_nw_error"));
const groupReceiveHandlerSignature = blockSignature(objectOf("OS_dispatch_data"), objectOf("OS_nw_content_context"), "B");

export class NetworkObjects {
    readonly deallocs: NativePointer[];
    readonly #connectionClass: NativePointer;
    readonly #groupClass: NativePointer;
    readonly #readRequestClass: NativePointer;
    readonly #isaClassMask: NativePointer;
    readonly #retainWeakReference: NativePointer;
    readonly #retainConnection: Retain;
    readonly #retainGroup: Retain;
    readonly #mallocSize: NativeFunction<UInt64, [NativePointerValue]>;
    readonly #classOf: NativeFunction<NativePointer, [NativePointerValue]>;
    readonly #instanceSizeOf: NativeFunction<UInt64, [NativePointerValue]>;
    readonly #blocks: BlockRuntime;

    constructor(blocks: BlockRuntime) {
        const objc = Process.getModuleByName("libobjc.A.dylib");
        const exclusive: NativeFunctionOptions = { scheduling: "exclusive" };
        const classNamed = new NativeFunction(objc.getExportByName("objc_getClass"), "pointer", ["pointer"]);
        const selectorNamed = new NativeFunction(objc.getExportByName("sel_registerName"), "pointer", ["pointer"]);
        const implementationOf = new NativeFunction(objc.getExportByName("class_getMethodImplementation"), "pointer",
            ["pointer", "pointer"]);

        const dealloc = selectorNamed(Memory.allocUtf8String("dealloc"));
        const retainWeakReference = selectorNamed(Memory.allocUtf8String("retainWeakReference"));
        const retainOf = (cls: NativePointer): Retain =>
            new NativeFunction(implementationOf(cls, retainWeakReference), "uint8", ["pointer", "pointer"], exclusive);

        this.#connectionClass = classNamed(Memory.allocUtf8String("NWConcrete_nw_connection"));
        this.#groupClass = classNamed(Memory.allocUtf8String("NWConcrete_nw_connection_group"));
        this.deallocs = [implementationOf(this.#connectionClass, dealloc), implementationOf(this.#groupClass, dealloc)];
        this.#readRequestClass = classNamed(Memory.allocUtf8String("NWConcrete_nw_read_request"));
        this.#isaClassMask = objc.getExportByName("objc_debug_isa_class_mask").readPointer();
        this.#retainWeakReference = retainWeakReference;
        this.#retainConnection = retainOf(this.#connectionClass);
        this.#retainGroup = retainOf(this.#groupClass);
        this.#mallocSize = new NativeFunction(Module.getGlobalExportByName("malloc_size"), "size_t", ["pointer"], exclusive);
        this.#classOf = new NativeFunction(objc.getExportByName("object_getClass"), "pointer", ["pointer"], exclusive);
        this.#instanceSizeOf = new NativeFunction(objc.getExportByName("class_getInstanceSize"), "size_t", ["pointer"]);
        this.#blocks = blocks;
    }

    findExisting(isDeallocating: (object: NativePointer) => boolean): ExistingConnections {
        const classes = [this.#connectionClass, this.#groupClass, this.#readRequestClass];
        const candidates = Memory.findPointers(Process.enumerateRanges("rw-"), classes, { mask: this.#isaClassMask });
        const retained = (cls: NativePointer, retain: Retain) => this.#instancesOf(cls, candidates)
            .filter(object => !isDeallocating(object) && retain(object, this.#retainWeakReference) !== 0);
        const connections = retained(this.#connectionClass, this.#retainConnection);
        const groups = retained(this.#groupClass, this.#retainGroup);
        const groupHandlers = groups.flatMap(group => this.#receiveHandlerOf(group));
        const receivingGroups = new Set(groupHandlers.map(({ group }) => group.toString()));
        const live = new Set(connections.map(connection => connection.toString()));
        const pendingReads = this.#instancesOf(this.#readRequestClass, candidates)
            .flatMap(request => this.#pendingReadIn(request, live))
            .filter(({ completion }) => !this.#holdsAny(completion, receivingGroups));
        return { connections, pendingReads, groups, groupHandlers };
    }

    #instancesOf(cls: NativePointer, candidates: MemoryPointerMatch[]): NativePointer[] {
        const instanceSize = this.#instanceSizeOf(cls).toNumber();
        return candidates
            .filter(({ address, value }) => value.and(this.#isaClassMask).equals(cls)
                && address.and(OBJECT_ALIGNMENT_MASK).isNull()
                && this.#allocationSizeOf(address) >= instanceSize
                && this.#classOf(address).equals(cls))
            .map(({ address }) => address);
    }

    #receiveHandlerOf(group: NativePointer): GroupHandler[] {
        const size = this.#allocationSizeOf(group);
        for (let offset = Process.pointerSize; offset < size; offset += Process.pointerSize) {
            const value = group.add(offset).readPointer().strip();
            if (this.#isCompletionBlock(value) && this.#hasGroupReceiveSignature(value)) {
                return [{ handler: value, group }];
            }
        }
        return [];
    }

    #holdsAny(object: NativePointer, held: Set<string>): boolean {
        const size = this.#allocationSizeOf(object);
        for (let offset = Process.pointerSize; offset < size; offset += Process.pointerSize) {
            if (held.has(object.add(offset).readPointer().strip().toString())) {
                return true;
            }
        }
        return false;
    }

    #pendingReadIn(request: NativePointer, live: Set<string>): PendingRead[] {
        const size = this.#allocationSizeOf(request);
        let completion: NativePointer | null = null;
        let connection: NativePointer | null = null;
        for (let offset = Process.pointerSize; offset < size; offset += Process.pointerSize) {
            const value = request.add(offset).readPointer().strip();
            if (connection === null && live.has(value.toString())) {
                connection = value;
            } else if (completion === null && this.#isCompletionBlock(value)) {
                completion = value;
            }
        }
        if (completion === null || connection === null) {
            return [];
        }
        const delivery = this.#deliveryOf(completion);
        return (delivery !== null) ? [{ completion, connection, delivery }] : [];
    }

    #isCompletionBlock(value: NativePointer): boolean {
        return !value.isNull()
            && this.#allocationSizeOf(value) !== 0
            && this.#blocks.isMallocBlock(value)
            && Process.findRangeByAddress(this.#blocks.invokeOf(value))?.protection.includes("x") === true;
    }

    #deliveryOf(completion: NativePointer): ReadDelivery | null {
        if (this.#signatureMatches(completion, receiveCompletionSignature)) {
            return "one";
        }
        return this.#signatureMatches(completion, batchCompletionSignature) ? "batch" : null;
    }

    #hasGroupReceiveSignature(block: NativePointer): boolean {
        return this.#signatureMatches(block, groupReceiveHandlerSignature);
    }

    #signatureMatches(block: NativePointer, pattern: RegExp): boolean {
        const signature = this.#blocks.signatureOf(block);
        return signature !== null && pattern.test(signature);
    }

    #allocationSizeOf(address: NativePointer): number {
        try {
            return this.#mallocSize(address).toNumber();
        } catch (e) {
            return 0;
        }
    }
}

function blockSignature(...parameters: string[]): RegExp {
    return new RegExp(`^v\\d+@\\?0${parameters.map(parameter => `${parameter}\\d+`).join("")}$`);
}

function objectOf(type: string): string {
    return `@"(NSObject)?<?${type}>?"`;
}
