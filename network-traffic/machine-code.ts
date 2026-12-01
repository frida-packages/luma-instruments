import type { CodeArchitecture, FunctionExtent } from "./executable-image.js";

export interface MachineCode {
    findCallsPassing(code: MemoryRange[], address: NativePointer): PassingCall[];
    findReferencesTo(code: MemoryRange[], address: NativePointer): NativePointer[];
    callees(caller: FunctionExtent): NativePointer[];
    findCallsTo(code: MemoryRange[], callee: NativePointer): NativePointer[];
    passesOwnArguments(caller: FunctionExtent, site: NativePointer, count: number): boolean;
    findCallTargets(code: MemoryRange[], base: NativePointer): Int32Array;
}

export interface PassingCall {
    site: NativePointer;
    callee: NativePointer;
    argument: number;
    constants: Map<number, number>;
}

export function machineCodeFor(architecture: CodeArchitecture): MachineCode {
    return (architecture === "arm64") ? arm64 : x64;
}

const callSetupLimit = 16;
const jumpsFollowedLimit = 2;
const argumentRegisterCount = 8;

type SetupEnd =
    | { kind: "call"; callee: NativePointer }
    | { kind: "return" }
    | { kind: "unknown" };

const arm64: MachineCode = {
    findCallsPassing(code, address) {
        const found: PassingCall[] = [];
        for (const load of findArm64AddressLoads(code, address)) {
            const constants = new Map<number, number>();
            const end = followArm64CallSetup(load.address.add(4), constants);
            if (end.kind === "call") {
                found.push({ site: load.address, callee: end.callee, argument: load.register, constants });
            } else if (end.kind === "return") {
                const helper = arm64HelperEntry(load.address);
                for (const caller of findArm64CallsTo(code, helper)) {
                    const callerConstants = new Map(constants);
                    const callerEnd = followArm64CallSetup(caller.add(4), callerConstants);
                    if (callerEnd.kind === "call") {
                        found.push({ site: caller, callee: callerEnd.callee, argument: load.register, constants: callerConstants });
                    }
                }
            }
        }
        return found;
    },

    findReferencesTo(code, address) {
        return findArm64AddressReferences(code, address).map(load => load.address);
    },

    callees(caller) {
        const words = new Uint32Array(caller.start.readByteArray(byteDistance(caller.start, caller.end) & ~3)!);
        return [...words].flatMap((word, i) => (isArm64BranchWithLink(word) || isArm64Branch(word))
            ? [arm64BranchTarget(caller.start.add(i * 4), word)]
            : []).filter(target => !isWithin(caller, target));
    },

    findCallsTo(code, callee) {
        return findArm64CallsTo(code, callee);
    },

    passesOwnArguments(caller, site, count) {
        const words = new Uint32Array(caller.start.readByteArray(byteDistance(caller.start, site))!);
        return words.every(word => isArm64Prologue(word, count));
    },

    findCallTargets(code, base) {
        return scanner().callTargets("arm64", code, base);
    },
};

interface AddressLoad {
    address: NativePointer;
    register: number;
}

const arm64AddImmediate = 0x91000000;
const arm64AddImmediateMask = 0xfffffc00;
const arm64PageLoadWindow = 8;

function findArm64AddressLoads(code: MemoryRange[], address: NativePointer): AddressLoad[] {
    return findArm64AddressReferences(code, address).filter(load => load.register < argumentRegisterCount);
}

function findArm64AddressReferences(code: MemoryRange[], address: NativePointer): AddressLoad[] {
    const pageOffset = address.and(0xfff).toUInt32();
    const page = address.sub(pageOffset);
    const pattern = wordPattern(arm64AddImmediate | (pageOffset << 10), arm64AddImmediateMask);
    return code.flatMap(range => scanWords(range, pattern))
        .filter(add => arm64PageLoadPrecedes(add, page))
        .map(add => ({ address: add, register: add.readU32() & 0x1f }));
}

function arm64PageLoadPrecedes(add: NativePointer, page: NativePointer): boolean {
    const register = (add.readU32() >>> 5) & 0x1f;
    for (let i = 1; i <= arm64PageLoadWindow; i++) {
        const address = add.sub(i * 4);
        const word = address.readU32();
        if (isArm64PageAddress(word) && (word & 0x1f) === register) {
            return arm64PageAddressTarget(address, word).equals(page);
        }
    }
    return false;
}

function followArm64CallSetup(start: NativePointer, constants: Map<number, number>): SetupEnd {
    let cursor = start;
    let jumpsFollowed = 0;
    for (let i = 0; i !== callSetupLimit; i++) {
        const word = cursor.readU32();
        if (isArm64MoveWide(word)) {
            const register = word & 0x1f;
            if (register < argumentRegisterCount) {
                constants.set(register, ((word >>> 5) & 0xffff) * 2 ** (16 * ((word >>> 21) & 3)));
            }
        } else if (isArm64BranchWithLink(word)) {
            return { kind: "call", callee: arm64BranchTarget(cursor, word) };
        } else if (isArm64Branch(word)) {
            if (jumpsFollowed++ === jumpsFollowedLimit) {
                return { kind: "unknown" };
            }
            cursor = arm64BranchTarget(cursor, word);
            continue;
        } else if (isArm64Return(word)) {
            return { kind: "return" };
        } else if (isArm64ControlFlow(word)) {
            return { kind: "unknown" };
        }
        cursor = cursor.add(4);
    }
    return { kind: "unknown" };
}

function arm64HelperEntry(add: NativePointer): NativePointer {
    let entry = add;
    for (;;) {
        const word = entry.sub(4).readU32();
        if (!isArm64PageAddress(word) && !isArm64MoveWide(word) && !isArm64AddImmediate(word)) {
            return entry;
        }
        entry = entry.sub(4);
    }
}

function findArm64CallsTo(code: MemoryRange[], callee: NativePointer): NativePointer[] {
    return scanner().callsTo("arm64", code, callee);
}

function isArm64Prologue(word: number, argumentCount: number): boolean {
    const hint = ((word & 0xfffff01f) >>> 0) === 0xd503201f;
    const storePair = ((word & 0x3e400000) >>> 0) === 0x28000000;
    const storeRegister = ((word & 0xbfc00000) >>> 0) === 0xb9000000;
    const addImmediate = ((word & 0x1f000000) >>> 0) === 0x11000000;
    const moveRegister = ((word & 0x7fe0ffe0) >>> 0) === 0x2a0003e0;
    return hint || storePair || storeRegister || ((addImmediate || moveRegister) && (word & 0x1f) >= argumentCount);
}

function scanWords(range: MemoryRange, pattern: string): NativePointer[] {
    return Memory.scanSync(range.base, range.size, pattern)
        .map(match => match.address)
        .filter(site => (site.toUInt32() & 3) === 0);
}



function isArm64PageAddress(word: number): boolean {
    return ((word & 0x9f000000) >>> 0) === 0x90000000;
}

function arm64PageAddressTarget(address: NativePointer, word: number): NativePointer {
    const low = (word >>> 29) & 3;
    const high = (word >>> 5) & 0x7ffff;
    const pages = signExtended(high * 4 + low, 21);
    return offsetBy(address.and(ptr(0xfff).not()), pages * 4096);
}

function isArm64AddImmediate(word: number): boolean {
    return ((word & 0xffc00000) >>> 0) === arm64AddImmediate;
}

function isArm64MoveWide(word: number): boolean {
    return ((word & 0x7f800000) >>> 0) === 0x52800000;
}

function isArm64BranchWithLink(word: number): boolean {
    return ((word & 0xfc000000) >>> 0) === 0x94000000;
}

function isArm64Branch(word: number): boolean {
    return ((word & 0xfc000000) >>> 0) === 0x14000000;
}

function isArm64Return(word: number): boolean {
    return ((word & 0xfffffbff) >>> 0) === 0xd65f0bff || word >>> 0 === 0xd65f03c0;
}

function isArm64ControlFlow(word: number): boolean {
    const conditionalBranch = ((word & 0xff000010) >>> 0) === 0x54000000;
    const compareAndBranch = ((word & 0x7e000000) >>> 0) === 0x34000000;
    const testAndBranch = ((word & 0x7e000000) >>> 0) === 0x36000000;
    const registerBranch = ((word & 0xfe000000) >>> 0) === 0xd6000000;
    return conditionalBranch || compareAndBranch || testAndBranch || registerBranch;
}

function arm64BranchTarget(address: NativePointer, word: number): NativePointer {
    return offsetBy(address, signExtended(word & 0x3ffffff, 26) * 4);
}

const x64ReferenceWindow = 0x10000;
const x64LeaLength = 7;
const x64CallLength = 5;
const x64ShortJumpLength = 2;
const x64ArgumentRegisters = new Map([[7, 0], [6, 1], [2, 2], [1, 3], [8, 4], [9, 5]]);
const x64PathRegisterLeas = ["0d", "15"].map(modrm => ({ bytes: `48 8d ${modrm}`, mask: "ff ff ff", length: x64LeaLength }));
const x64AnyRegisterLea = { bytes: "48 8d 05", mask: "fb ff c7", length: x64LeaLength };
const int32Range = 2 ** 31;
const x64SubtractFromStackPointer = 0xec;
const x64EndBranch = 0xfa1e0ff3;

const x64: MachineCode = {
    findCallsPassing(code, address) {
        const found: PassingCall[] = [];
        for (const load of code.flatMap(range => findX64AddressLoads(range, address))) {
            const constants = new Map<number, number>();
            const end = followX64CallSetup(load.address.add(x64LeaLength), constants);
            if (end.kind === "call") {
                found.push({ site: load.address, callee: end.callee, argument: load.register, constants });
            }
        }
        return found;
    },

    findReferencesTo(code, address) {
        return code.flatMap(range => findX64RelativeReferences(range, address, x64AnyRegisterLea));
    },

    callees(caller) {
        const size = byteDistance(caller.start, caller.end);
        const bytes = new Uint8Array(caller.start.readByteArray(size)!);
        const view = new DataView(bytes.buffer);
        const targets: NativePointer[] = [];
        for (let i = 0; i + x64CallLength <= size; i++) {
            if (bytes[i] === 0xe8 || bytes[i] === 0xe9) {
                targets.push(offsetBy(caller.start.add(i + x64CallLength), view.getInt32(i + 1, true)));
            }
        }
        return targets.filter(target => !isWithin(caller, target));
    },

    findCallsTo(code, callee) {
        return scanner().callsTo("x64", code, callee);
    },

    passesOwnArguments(caller, site, count) {
        let cursor = caller.start;
        while (cursor.compare(site) < 0) {
            const length = x64PrologueLength(cursor, count);
            if (length === null) {
                return false;
            }
            cursor = cursor.add(length);
        }
        return cursor.equals(site);
    },

    findCallTargets(code, base) {
        return scanner().callTargets("x64", code, base);
    },
};

function findX64AddressLoads(range: MemoryRange, address: NativePointer): AddressLoad[] {
    return x64PathRegisterLeas.flatMap(lea => findX64RelativeReferences(range, address, lea))
        .map(lea => ({ address: lea, register: x64ArgumentRegisters.get(x64LeaRegister(lea)) }))
        .filter((load): load is AddressLoad => load.register !== undefined);
}

interface X64RelativeEncoding {
    bytes: string;
    mask: string;
    length: number;
}

function findX64RelativeReferences(range: MemoryRange, target: NativePointer, encoding: X64RelativeEncoding): NativePointer[] {
    return scanRelativeWindows(range, x64ReferenceWindow, (windowStart, windowEnd) => {
        const largest = signedDistance(windowStart.add(encoding.length), target);
        const smallest = signedDistance(windowEnd.sub(1).add(encoding.length), target);
        if (largest < -int32Range || smallest >= int32Range) {
            return [];
        }
        return [...new Set([smallest, largest].map(distance => (distance >>> 16) & 0xffff))]
            .map(high => `${encoding.bytes} 00 00 ${hexByte(high & 0xff)} ${hexByte(high >>> 8)} : ${encoding.mask} 00 00 ff ff`);
    }).filter(site => offsetBy(site.add(encoding.length), site.add(encoding.length - 4).readS32()).equals(target));
}

function x64LeaRegister(lea: NativePointer): number {
    return ((lea.add(2).readU8() >>> 3) & 7) | ((lea.readU8() & 0x4) << 1);
}

function followX64CallSetup(start: NativePointer, constants: Map<number, number>): SetupEnd {
    let cursor = start;
    let pushed: number | null = null;
    let jumpsFollowed = 0;
    for (let i = 0; i !== callSetupLimit; i++) {
        const prefix = cursor.readU8();
        const rex = ((prefix & 0xf0) === 0x40) ? prefix : 0;
        const opcodeAddress = (rex !== 0) ? cursor.add(1) : cursor;
        const opcode = opcodeAddress.readU8();
        const modrm = opcodeAddress.add(1).readU8();
        if (opcode >= 0xb8 && opcode <= 0xbf && (rex & 0x8) === 0) {
            setX64Constant(constants, (opcode - 0xb8) | ((rex & 1) << 3), opcodeAddress.add(1).readU32());
            cursor = opcodeAddress.add(5);
        } else if (rex === 0 && opcode === 0x6a) {
            pushed = opcodeAddress.add(1).readS8();
            cursor = opcodeAddress.add(2);
        } else if (rex === 0 && opcode === 0x68) {
            pushed = opcodeAddress.add(1).readS32();
            cursor = opcodeAddress.add(5);
        } else if (opcode >= 0x58 && opcode <= 0x5f && pushed !== null) {
            setX64Constant(constants, (opcode - 0x58) | ((rex & 1) << 3), pushed);
            pushed = null;
            cursor = opcodeAddress.add(1);
        } else if (isX64RegisterToRegister(opcode, modrm)) {
            const destination = x64RegisterToRegisterDestination(opcode, modrm, rex);
            const zeroing = (opcode === 0x31 || opcode === 0x33) && (modrm & 7) === ((modrm >>> 3) & 7);
            if (zeroing) {
                setX64Constant(constants, destination, 0);
            } else {
                forgetX64Constant(constants, destination);
            }
            cursor = opcodeAddress.add(2);
        } else if (rex === 0 && opcode === 0xe8) {
            return { kind: "call", callee: offsetBy(cursor.add(x64CallLength), cursor.add(1).readS32()) };
        } else if (rex === 0 && (opcode === 0xe9 || opcode === 0xeb)) {
            if (jumpsFollowed++ === jumpsFollowedLimit) {
                return { kind: "unknown" };
            }
            cursor = (opcode === 0xe9)
                ? offsetBy(cursor.add(x64CallLength), cursor.add(1).readS32())
                : offsetBy(cursor.add(x64ShortJumpLength), cursor.add(1).readS8());
        } else {
            return { kind: "unknown" };
        }
    }
    return { kind: "unknown" };
}

function setX64Constant(constants: Map<number, number>, register: number, value: number): void {
    const argument = x64ArgumentRegisters.get(register);
    if (argument !== undefined) {
        constants.set(argument, value);
    }
}

function forgetX64Constant(constants: Map<number, number>, register: number): void {
    const argument = x64ArgumentRegisters.get(register);
    if (argument !== undefined) {
        constants.delete(argument);
    }
}

function x64PrologueLength(cursor: NativePointer, argumentCount: number): number | null {
    const prefix = cursor.readU8();
    const rex = ((prefix & 0xf0) === 0x40) ? prefix : 0;
    const opcodeAddress = (rex !== 0) ? cursor.add(1) : cursor;
    const opcode = opcodeAddress.readU8();
    const modrm = opcodeAddress.add(1).readU8();
    const prefixLength = (rex !== 0) ? 1 : 0;
    if (opcode >= 0x50 && opcode <= 0x57) {
        return prefixLength + 1;
    }
    if (isX64RegisterToRegister(opcode, modrm)) {
        const argument = x64ArgumentRegisters.get(x64RegisterToRegisterDestination(opcode, modrm, rex));
        return (argument === undefined || argument >= argumentCount) ? prefixLength + 2 : null;
    }
    if (opcode === 0x83 && modrm === x64SubtractFromStackPointer) {
        return prefixLength + 3;
    }
    if (rex === 0 && cursor.readU32() === x64EndBranch) {
        return 4;
    }
    return null;
}

function isX64RegisterToRegister(opcode: number, modrm: number): boolean {
    const registerOperands = (modrm & 0xc0) === 0xc0;
    return registerOperands && (opcode === 0x31 || opcode === 0x33 || opcode === 0x89 || opcode === 0x8b);
}

function x64RegisterToRegisterDestination(opcode: number, modrm: number, rex: number): number {
    const toRm = opcode === 0x31 || opcode === 0x89;
    return toRm ? (modrm & 7) | ((rex & 1) << 3) : ((modrm >>> 3) & 7) | ((rex & 4) << 1);
}

type WindowPatterns = (windowStart: NativePointer, windowEnd: NativePointer) => string[];

const longestPattern = 8;

function scanRelativeWindows(range: MemoryRange, windowSize: number, patternsFor: WindowPatterns): NativePointer[] {
    const matches: NativePointer[] = [];
    const end = range.base.add(range.size);
    for (let windowStart = range.base; windowStart.compare(end) < 0; windowStart = windowStart.add(windowSize)) {
        const windowEnd = earlier(windowStart.add(windowSize), end);
        const scanned = byteDistance(windowStart, earlier(windowEnd.add(longestPattern - 1), end));
        for (const pattern of patternsFor(windowStart, windowEnd)) {
            for (const { address } of Memory.scanSync(windowStart, scanned, pattern)) {
                if (address.compare(windowEnd) < 0) {
                    matches.push(address);
                }
            }
        }
    }
    return matches;
}

type ScannedArchitecture = "arm64" | "x64";

let codeScanner: CodeScanner | null = null;

function scanner(): CodeScanner {
    codeScanner ??= new CodeScanner();
    return codeScanner;
}

class CodeScanner {
    readonly #module = new CModule(codeScannerSource);
    readonly #callTargets = {
        arm64: this.#scanFunction("arm64_call_targets"),
        x64: this.#scanFunction("x64_call_targets"),
    };
    readonly #callSites = {
        arm64: this.#scanFunction("arm64_calls_to"),
        x64: this.#scanFunction("x64_calls_to"),
    };
    readonly #free = new NativeFunction(this.#module.free_scan_result, "void", ["pointer"]);

    callTargets(architecture: ScannedArchitecture, code: MemoryRange[], base: NativePointer): Int32Array {
        const result = Memory.alloc(Process.pointerSize);
        const count = this.#callTargets[architecture](codeRanges(code), code.length, base, result);
        const offsets = new Int32Array(result.readPointer().readByteArray(count * 4)!);
        this.#free(result.readPointer());
        return offsets;
    }

    callsTo(architecture: ScannedArchitecture, code: MemoryRange[], callee: NativePointer): NativePointer[] {
        const result = Memory.alloc(Process.pointerSize);
        const count = this.#callSites[architecture](codeRanges(code), code.length, callee, result);
        const sites = Array.from({ length: count }, (_, i) => result.readPointer().add(i * Process.pointerSize).readPointer());
        this.#free(result.readPointer());
        return sites;
    }

    #scanFunction(name: string) {
        return new NativeFunction(this.#module[name], "uint", ["pointer", "uint", "pointer", "pointer"]);
    }
}

const codeRangeSize = 16;

function codeRanges(code: MemoryRange[]): NativePointer {
    const ranges = Memory.alloc(code.length * codeRangeSize);
    code.forEach((range, i) => {
        const entry = ranges.add(i * codeRangeSize);
        entry.writePointer(range.base);
        entry.add(Process.pointerSize).writeU64(range.size);
    });
    return ranges;
}

const codeScannerSource = `
#include <glib.h>

typedef struct _CodeRange CodeRange;

struct _CodeRange
{
  const guint8 * base;
  guint64 size;
};

static guint collect_offsets (const guint8 * bits, guint64 n_slots, guint granularity, gint32 ** result);
static guint64 span_from (const CodeRange * ranges, guint n_ranges, const guint8 * base);

guint
arm64_call_targets (const CodeRange * ranges, guint n_ranges, const guint8 * base, gint32 ** result)
{
  guint64 n_slots = span_from (ranges, n_ranges, base) / 4;
  guint8 * bits = g_malloc0 (n_slots / 8 + 1);
  guint r;

  for (r = 0; r != n_ranges; r++)
  {
    const guint32 * cursor = (const guint32 *) ranges[r].base;
    const guint32 * end = cursor + ranges[r].size / 4;
    guint64 slot = (guint64) ((const guint8 *) cursor - base) / 4;
    guint32 previous = 0;

    for (; cursor != end; cursor++, slot++)
    {
      guint32 word = *cursor;
      guint32 kind = word & 0xfc000000;
      guint64 target;

      if (kind == 0x94000000 || (kind == 0x14000000
          && (previous == 0xd50323bf || (previous & 0xffc07fff) == 0xa8c07bfd)))
      {
        target = slot + (guint64) (((gint64) (gint32) (word << 6)) >> 6);
      }
      else if ((word == 0xd503233f || (word & 0xffffff7f) == 0xd503245f
            || (word & 0xff8003ff) == 0xd10003ff || (word & 0xffe003e0) == 0xa9a003e0
            || (word & 0xffe003e0) == 0x6da003e0)
          && ((previous & 0xfffffbff) == 0xd65f0bff || previous == 0xd65f03c0
            || (previous & 0xfc000000) == 0x14000000
            || (previous & 0xffe0001f) == 0xd4200000 || (previous & 0xffe0001f) == 0xd4400000))
      {
        target = slot;
      }
      else
      {
        target = n_slots;
      }

      if (target < n_slots)
        bits[target >> 3] |= 1 << (target & 7);

      previous = word;
    }
  }

  return collect_offsets (bits, n_slots, 4, result);
}

guint
x64_call_targets (const CodeRange * ranges, guint n_ranges, const guint8 * base, gint32 ** result)
{
  guint64 n_slots = span_from (ranges, n_ranges, base);
  guint8 * bits = g_malloc0 (n_slots / 8 + 1);
  guint r;

  for (r = 0; r != n_ranges; r++)
  {
    const guint8 * cursor = ranges[r].base;
    const guint8 * end = (ranges[r].size >= 5) ? cursor + ranges[r].size - 4 : cursor;
    guint64 next_slot = (guint64) (cursor - base) + 5;

    for (; cursor != end; cursor++, next_slot++)
    {
      guint64 target;
      const guint8 * target_address;
      guint i;

      if (*cursor != 0xe8)
        continue;

      target = next_slot + (guint64) (gint64) *(const gint32 *) (cursor + 1);
      if (target >= n_slots)
        continue;

      target_address = base + target;
      for (i = 0; i != n_ranges; i++)
      {
        if (target_address >= ranges[i].base && target_address < ranges[i].base + ranges[i].size)
        {
          bits[target >> 3] |= 1 << (target & 7);
          break;
        }
      }
    }
  }

  return collect_offsets (bits, n_slots, 1, result);
}

guint
arm64_calls_to (const CodeRange * ranges, guint n_ranges, const guint8 * callee, gpointer ** result)
{
  GArray * sites = g_array_new (FALSE, FALSE, sizeof (gpointer));
  guint count;
  guint r;

  for (r = 0; r != n_ranges; r++)
  {
    const guint32 * cursor = (const guint32 *) ranges[r].base;
    const guint32 * end = cursor + ranges[r].size / 4;
    gint64 distance = (callee - (const guint8 *) cursor) / 4;

    for (; cursor != end; cursor++, distance--)
    {
      guint32 word = *cursor;

      if (word == (0x94000000 | ((guint32) distance & 0x3ffffff)) && distance >= -0x2000000 && distance < 0x2000000)
      {
        gpointer site = (gpointer) cursor;
        g_array_append_val (sites, site);
      }
    }
  }

  count = sites->len;
  *result = (gpointer *) g_array_free (sites, FALSE);

  return count;
}

guint
x64_calls_to (const CodeRange * ranges, guint n_ranges, const guint8 * callee, gpointer ** result)
{
  GArray * sites = g_array_new (FALSE, FALSE, sizeof (gpointer));
  guint count;
  guint r;

  for (r = 0; r != n_ranges; r++)
  {
    const guint8 * cursor = ranges[r].base;
    const guint8 * end = (ranges[r].size >= 5) ? cursor + ranges[r].size - 4 : cursor;
    gint64 distance = callee - (cursor + 5);

    for (; cursor != end; cursor++, distance--)
    {
      if (*cursor == 0xe8 && (gint64) *(const gint32 *) (cursor + 1) == distance)
      {
        gpointer site = (gpointer) cursor;
        g_array_append_val (sites, site);
      }
    }
  }

  count = sites->len;
  *result = (gpointer *) g_array_free (sites, FALSE);

  return count;
}

void
free_scan_result (gpointer result)
{
  g_free (result);
}

static guint
collect_offsets (const guint8 * bits, guint64 n_slots, guint granularity, gint32 ** result)
{
  GArray * offsets = g_array_new (FALSE, FALSE, sizeof (gint32));
  const guint8 * cursor = bits;
  const guint8 * end = bits + (n_slots + 7) / 8;
  gint32 first_offset = 0;
  gint32 stride = 8 * granularity;
  guint count;

  for (; cursor != end; cursor++, first_offset += stride)
  {
    guint8 byte = *cursor;
    gint32 offset = first_offset;

    for (; byte != 0; byte >>= 1, offset += granularity)
    {
      if ((byte & 1) != 0)
        g_array_append_val (offsets, offset);
    }
  }

  g_free ((gpointer) bits);

  count = offsets->len;
  *result = (gint32 *) g_array_free (offsets, FALSE);

  return count;
}

static guint64
span_from (const CodeRange * ranges, guint n_ranges, const guint8 * base)
{
  guint64 span = 0;
  guint r;

  for (r = 0; r != n_ranges; r++)
  {
    guint64 end = (guint64) (ranges[r].base + ranges[r].size - base);
    if (end > span)
      span = end;
  }

  return span;
}
`;

function isWithin(extent: FunctionExtent, address: NativePointer): boolean {
    return address.compare(extent.start) >= 0 && address.compare(extent.end) < 0;
}

function wordPattern(value: number, mask: number): string {
    return `${littleEndianHex(value)} : ${littleEndianHex(mask)}`;
}

function littleEndianHex(word: number): string {
    return [0, 8, 16, 24].map(shift => hexByte((word >>> shift) & 0xff)).join(" ");
}

function hexByte(value: number): string {
    return value.toString(16).padStart(2, "0");
}

function signExtended(value: number, bits: number): number {
    const sign = 2 ** (bits - 1);
    return (value >= sign) ? value - 2 * sign : value;
}

function offsetBy(address: NativePointer, delta: number): NativePointer {
    return (delta >= 0) ? address.add(delta) : address.sub(-delta);
}

function signedDistance(from: NativePointer, to: NativePointer): number {
    return (to.compare(from) >= 0) ? byteDistance(from, to) : -byteDistance(to, from);
}

function byteDistance(from: NativePointer, to: NativePointer): number {
    return Number(to.sub(from).toString());
}

function earlier(a: NativePointer, b: NativePointer): NativePointer {
    return (a.compare(b) <= 0) ? a : b;
}
