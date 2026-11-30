const BLOCK_HAS_COPY_DISPOSE = 1 << 25;
const BLOCK_IS_GLOBAL = 1 << 28;
const BLOCK_HAS_SIGNATURE = 1 << 30;

const flagsOffset = Process.pointerSize;
const invokeOffset = flagsOffset + 8;
const descriptorOffset = invokeOffset + Process.pointerSize;
const blockSize = descriptorOffset + Process.pointerSize;

export class BlockRuntime {
    readonly #copy = new NativeFunction(Module.getGlobalExportByName("_Block_copy"), "pointer", ["pointer"]);
    readonly #release = new NativeFunction(Module.getGlobalExportByName("_Block_release"), "void", ["pointer"]);
    readonly #mallocBlockClass = Module.getGlobalExportByName("_NSConcreteMallocBlock");
    readonly #globalBlockClass = Module.getGlobalExportByName("_NSConcreteGlobalBlock");
    readonly #globalBlockStorage: NativePointer[] = [];

    copy(block: NativePointer): NativePointer {
        return this.#copy(block);
    }

    release(block: NativePointer): void {
        this.#release(block);
    }

    invokeOf(block: NativePointer): NativePointer {
        return block.add(invokeOffset).readPointer().strip();
    }

    isMallocBlock(object: NativePointer): boolean {
        return object.readPointer().strip().equals(this.#mallocBlockClass);
    }

    signatureOf(block: NativePointer): string | null {
        const flags = block.add(flagsOffset).readU32();
        if ((flags & BLOCK_HAS_SIGNATURE) === 0) {
            return null;
        }
        const descriptor = block.add(descriptorOffset).readPointer().strip();
        const signatureSlot = ((flags & BLOCK_HAS_COPY_DISPOSE) !== 0) ? 4 : 2;
        return descriptor.add(signatureSlot * Process.pointerSize).readPointer().strip().readUtf8String();
    }

    makeGlobal(invoke: NativePointer): NativePointer {
        const descriptor = Memory.alloc(2 * Process.pointerSize);
        descriptor.writeULong(0);
        descriptor.add(Process.pointerSize).writeULong(blockSize);

        const block = Memory.alloc(blockSize);
        block.writePointer(this.#globalBlockClass);
        block.add(flagsOffset).writeU32(BLOCK_IS_GLOBAL);
        block.add(flagsOffset + 4).writeU32(0);
        const invokeSlot = block.add(invokeOffset);
        invokeSlot.writePointer(invoke.strip().sign("ia", invokeSlot));
        block.add(descriptorOffset).writePointer(descriptor);

        this.#globalBlockStorage.push(descriptor, invoke);
        return block;
    }
}
