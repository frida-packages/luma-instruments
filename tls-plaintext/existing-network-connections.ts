import type { BlockRuntime } from "./block.js";

export interface ExistingConnections {
    connections: NativePointer[];
    pendingReads: PendingRead[];
}

export interface PendingRead {
    completion: NativePointer;
    connection: NativePointer;
}

const OBJECT_ALIGNMENT_MASK = 15;

export class NetworkObjects {
    readonly connectionClass: NativePointer;
    readonly connectionDealloc: NativePointer;
    readonly #readRequestClass: NativePointer;
    readonly #isaClassMask: NativePointer;
    readonly #retainWeakReference: NativePointer;
    readonly #retainConnection: NativeFunction<number, [NativePointerValue, NativePointerValue]>;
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

        this.connectionClass = classNamed(Memory.allocUtf8String("NWConcrete_nw_connection"));
        this.connectionDealloc = implementationOf(this.connectionClass, selectorNamed(Memory.allocUtf8String("dealloc")));
        this.#readRequestClass = classNamed(Memory.allocUtf8String("NWConcrete_nw_read_request"));
        this.#isaClassMask = objc.getExportByName("objc_debug_isa_class_mask").readPointer();
        this.#retainWeakReference = selectorNamed(Memory.allocUtf8String("retainWeakReference"));
        this.#retainConnection = new NativeFunction(implementationOf(this.connectionClass, this.#retainWeakReference), "uint8",
            ["pointer", "pointer"], exclusive);
        this.#mallocSize = new NativeFunction(Module.getGlobalExportByName("malloc_size"), "size_t", ["pointer"], exclusive);
        this.#classOf = new NativeFunction(objc.getExportByName("object_getClass"), "pointer", ["pointer"], exclusive);
        this.#instanceSizeOf = new NativeFunction(objc.getExportByName("class_getInstanceSize"), "size_t", ["pointer"]);
        this.#blocks = blocks;
    }

    findExisting(isDeallocating: (connection: NativePointer) => boolean): ExistingConnections {
        const candidates = Memory.findPointers(Process.enumerateRanges("rw-"), [this.connectionClass, this.#readRequestClass],
            { mask: this.#isaClassMask });
        const connections = this.#instancesOf(this.connectionClass, candidates)
            .filter(connection => !isDeallocating(connection) && this.#retainConnection(connection, this.#retainWeakReference) !== 0);
        const live = new Set(connections.map(connection => connection.toString()));
        const pendingReads = this.#instancesOf(this.#readRequestClass, candidates).flatMap(request => this.#pendingReadIn(request, live));
        return { connections, pendingReads };
    }

    #instancesOf(cls: NativePointer, candidates: MemoryPointerMatch[]): NativePointer[] {
        const instanceSize = this.#instanceSizeOf(cls).toNumber();
        return candidates
            .filter(({ address, value }) => value.and(this.#isaClassMask).equals(cls)
                && address.and(OBJECT_ALIGNMENT_MASK).isNull()
                && this.#mallocSize(address).toNumber() >= instanceSize
                && this.#classOf(address).equals(cls))
            .map(({ address }) => address);
    }

    #pendingReadIn(request: NativePointer, live: Set<string>): PendingRead[] {
        const size = this.#mallocSize(request).toNumber();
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
        return (completion !== null && connection !== null) ? [{ completion, connection }] : [];
    }

    #isCompletionBlock(value: NativePointer): boolean {
        return !value.isNull()
            && this.#mallocSize(value).toNumber() !== 0
            && this.#blocks.isMallocBlock(value)
            && Process.findRangeByAddress(this.#blocks.invokeOf(value))?.protection.includes("x") === true;
    }
}
