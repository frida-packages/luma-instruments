import {
    EhFrameHeader,
    EhFrameTableEntry,
    Elf64Header,
    Elf64ProgramHeader,
    LinkeditDataCommand,
    LoadCommand,
    MachHeader64,
    Section64,
    SegmentCommand64,
    UnwindIndexEntry,
    UnwindInfoHeader,
    UnwindSecondLevelPage,
} from "./executable-headers.pat";

export type CodeArchitecture = "arm64" | "x64";

export interface ExecutableImage {
    architecture: CodeArchitecture;
    code: MemoryRange[];
    strings: MemoryRange[];
    functions: FunctionTable | null;
}

export interface FunctionExtent {
    start: NativePointer;
    end: NativePointer;
}

export function readExecutableImage(base: NativePointer): ExecutableImage | null {
    switch (base.readU32()) {
        case machOMagic:
            return readMachOImage(base);
        case elfMagic:
            return readElfImage(base);
        default:
            return null;
    }
}

const machOMagic = 0xfeedfacf;
const machOArchitectures = new Map<number, CodeArchitecture>([
    [0x0100000c, "arm64"],
    [0x01000007, "x64"],
]);
const segmentCommand = 0x19;
const functionStartsCommand = 0x26;
const pureInstructions = 0x80000000;
const sectionTypeMask = 0xff;
const cStringLiterals = 0x2;

function readMachOImage(base: NativePointer): ExecutableImage | null {
    const header = MachHeader64.at(base);
    const architecture = machOArchitectures.get(header.cpuType);
    if (architecture === undefined) {
        return null;
    }

    const segments: SegmentCommand64[] = [];
    let functionStarts: LinkeditDataCommand | null = null;
    let command = base.add(MachHeader64.size);
    for (let i = 0; i !== header.commandCount; i++) {
        const { command: kind, size } = LoadCommand.at(command);
        if (kind === segmentCommand) {
            segments.push(SegmentCommand64.at(command));
        } else if (kind === functionStartsCommand) {
            functionStarts = LinkeditDataCommand.at(command);
        }
        command = command.add(size);
    }

    const textSegment = segments.find(segment => segment.name === "__TEXT")!;
    const slide = base.sub(textSegment.vmAddress);
    const sections = segments.flatMap(segment => machOSections(segment));
    const linkedit = segments.find(segment => segment.name === "__LINKEDIT");
    const unwindInfo = sections.find(section => section.name === "__unwind_info");

    return {
        architecture,
        code: sections.filter(section => (section.flags & pureInstructions) !== 0).map(section => sectionRange(section, slide)),
        strings: sections.filter(section => (section.flags & sectionTypeMask) === cStringLiterals).map(section => sectionRange(section, slide)),
        functions: machOFunctionTableFrom(base, slide, linkedit, functionStarts, unwindInfo),
    };
}

function machOFunctionTableFrom(
    base: NativePointer,
    slide: NativePointer,
    linkedit: SegmentCommand64 | undefined,
    functionStarts: LinkeditDataCommand | null,
    unwindInfo: Section64 | undefined,
): FunctionTable | null {
    if (functionStarts !== null && linkedit !== undefined) {
        return machOFunctionTable(base, slide, linkedit, functionStarts);
    }
    if (unwindInfo !== undefined) {
        return compactUnwindFunctionTable(base, slide.add(unwindInfo.address));
    }
    return null;
}

function machOSections(segment: SegmentCommand64): Section64[] {
    const first = segment.$address.add(SegmentCommand64.size);
    return Array.from({ length: segment.sectionCount }, (_, i) => Section64.at(first.add(i * Section64.size)));
}

function sectionRange(section: Section64, slide: NativePointer): MemoryRange {
    return { base: slide.add(section.address), size: section.size.toNumber() };
}

function machOFunctionTable(
    base: NativePointer,
    slide: NativePointer,
    linkedit: SegmentCommand64,
    functionStarts: LinkeditDataCommand,
): FunctionTable {
    const linkeditStart = slide.add(linkedit.vmAddress).sub(linkedit.fileOffset);
    const encoded = new Uint8Array(linkeditStart.add(functionStarts.dataOffset).readByteArray(functionStarts.dataSize)!);
    const starts: number[] = [];
    let offset = 0;
    let delta = 0;
    let shift = 0;
    for (const byte of encoded) {
        delta += (byte & 0x7f) * 2 ** shift;
        shift += 7;
        if ((byte & 0x80) !== 0) {
            continue;
        }
        if (delta === 0) {
            break;
        }
        offset += delta;
        starts.push(offset);
        delta = 0;
        shift = 0;
    }
    return new FunctionTable(base, starts, false);
}

const supportedUnwindInfoVersion = 1;
const regularSecondLevelPage = 2;
const compressedSecondLevelPage = 3;
const regularEntrySize = 8;
const compressedFunctionOffsetMask = 0xffffff;

function compactUnwindFunctionTable(base: NativePointer, unwindInfo: NativePointer): FunctionTable | null {
    const header = UnwindInfoHeader.at(unwindInfo);
    if (header.version !== supportedUnwindInfoVersion) {
        return null;
    }
    const pagedEntries = Array.from({ length: header.indexCount - 1 },
        (_, i) => UnwindIndexEntry.at(unwindInfo.add(header.indexOffset + i * UnwindIndexEntry.size)));
    const starts = pagedEntries.flatMap(entry => secondLevelFunctionOffsets(unwindInfo.add(entry.secondLevelPageOffset), entry.functionOffset));
    return new FunctionTable(base, starts, true);
}

function secondLevelFunctionOffsets(page: NativePointer, firstFunctionOffset: number): number[] {
    const { kind, entriesOffset, entryCount } = UnwindSecondLevelPage.at(page);
    const entries = page.add(entriesOffset);
    switch (kind) {
        case regularSecondLevelPage:
            return Array.from({ length: entryCount }, (_, i) => entries.add(i * regularEntrySize).readU32());
        case compressedSecondLevelPage:
            return Array.from({ length: entryCount },
                (_, i) => firstFunctionOffset + (entries.add(i * 4).readU32() & compressedFunctionOffsetMask));
        default:
            return [];
    }
}

const elfMagic = 0x464c457f;
const elfClass64 = 2;
const elfArchitectures = new Map<number, CodeArchitecture>([
    [183, "arm64"],
    [62, "x64"],
]);
const loadableSegment = 1;
const ehFrameHeaderSegment = 0x6474e550;
const executableFlag = 0x1;
const writableFlag = 0x2;
const pageMask = 0xfff;
const supportedEhFrameHeader = { version: 1, framePointerEncoding: 0x1b, countEncoding: 0x03, tableEncoding: 0x3b };

function readElfImage(base: NativePointer): ExecutableImage | null {
    const header = Elf64Header.at(base);
    const architecture = elfArchitectures.get(header.machine);
    if (header.identification[4] !== elfClass64 || architecture === undefined) {
        return null;
    }

    const programHeaders = Array.from({ length: header.programHeaderCount },
        (_, i) => Elf64ProgramHeader.at(base.add(header.programHeaderOffset.toNumber() + i * header.programHeaderSize)));
    const loads = programHeaders.filter(segment => segment.type === loadableSegment);
    const bias = base.sub(loads[0].virtualAddress.toNumber() & ~pageMask);
    const code = loads.filter(segment => (segment.flags & executableFlag) !== 0);
    const readOnlyData = loads.filter(segment => (segment.flags & (executableFlag | writableFlag)) === 0);
    const ehFrameHeader = programHeaders.find(segment => segment.type === ehFrameHeaderSegment);

    return {
        architecture,
        code: code.map(segment => elfSegmentRange(segment, bias)),
        strings: (readOnlyData.length !== 0 ? readOnlyData : code).map(segment => elfSegmentRange(segment, bias)),
        functions: (ehFrameHeader !== undefined) ? elfFunctionTable(base, bias.add(ehFrameHeader.virtualAddress)) : null,
    };
}

function elfSegmentRange(segment: Elf64ProgramHeader, bias: NativePointer): MemoryRange {
    return { base: bias.add(segment.virtualAddress), size: segment.fileSize.toNumber() };
}

function elfFunctionTable(base: NativePointer, headerAddress: NativePointer): FunctionTable | null {
    const header = EhFrameHeader.at(headerAddress);
    if (header.version !== supportedEhFrameHeader.version
        || header.framePointerEncoding !== supportedEhFrameHeader.framePointerEncoding
        || header.countEncoding !== supportedEhFrameHeader.countEncoding
        || header.tableEncoding !== supportedEhFrameHeader.tableEncoding) {
        return null;
    }
    const headerOffset = Number(headerAddress.sub(base).toString());
    const entryWords = EhFrameTableEntry.size / 4;
    const table = new Int32Array(headerAddress.add(EhFrameHeader.size).readByteArray(header.count * EhFrameTableEntry.size)!);
    const starts = Array.from({ length: header.count }, (_, i) => headerOffset + table[i * entryWords]);
    return new FunctionTable(base, starts, false);
}

export class FunctionTable {
    readonly base: NativePointer;
    readonly mergesNeighbors: boolean;
    readonly #starts: number[];

    constructor(base: NativePointer, starts: number[], mergesNeighbors: boolean) {
        this.base = base;
        this.mergesNeighbors = mergesNeighbors;
        this.#starts = starts;
    }

    including(sortedStarts: Int32Array): FunctionTable {
        return new FunctionTable(this.base, mergeSorted(this.#starts, sortedStarts), false);
    }

    functionContaining(address: NativePointer): FunctionExtent | null {
        const offset = Number(address.sub(this.base).toString());
        const starts = this.#starts;
        let low = 0;
        let high = starts.length;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (starts[middle] <= offset) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        if (low === 0 || low === starts.length) {
            return null;
        }
        return { start: this.base.add(starts[low - 1]), end: this.base.add(starts[low]) };
    }
}

function mergeSorted(a: number[], b: Int32Array): number[] {
    const merged: number[] = [];
    let i = 0;
    let j = 0;
    while (i !== a.length || j !== b.length) {
        const next = (j === b.length || (i !== a.length && a[i] <= b[j])) ? a[i++] : b[j++];
        if (merged.length === 0 || merged[merged.length - 1] !== next) {
            merged.push(next);
        }
    }
    return merged;
}
