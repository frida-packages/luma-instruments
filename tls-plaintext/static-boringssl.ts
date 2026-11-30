import type { ExecutableImage, FunctionExtent, FunctionTable } from "./executable-image.js";
import { machineCodeFor, type MachineCode } from "./machine-code.js";

export type BoringSslLocation =
    | { kind: "absent" }
    | { kind: "unplaced"; reason: string }
    | { kind: "placed"; entryPoints: BoringSslEntryPoints };

export interface BoringSslEntryPoints {
    read: NativePointer;
    write: NativePointer;
    doHandshake: NativePointer;
    newSession: NativePointer | null;
    setHostName: NativePointer | null;
}

export interface ErrorReportingFunction {
    extent: FunctionExtent;
    reasons: Set<number>;
    reporters: Set<string>;
}

export function locateStaticBoringSsl(image: ExecutableImage): BoringSslLocation {
    const sourcePaths = findSslLibSourcePaths(image.strings);
    if (sourcePaths.length === 0) {
        return { kind: "absent" };
    }
    if (sourcePaths.length > 1) {
        return { kind: "unplaced", reason: `${sourcePaths.length} copies of ssl_lib.cc` };
    }
    if (image.functions === null) {
        return { kind: "unplaced", reason: "no table of its functions" };
    }
    const machineCode = machineCodeFor(image.architecture);
    const listed = placeEntryPoints(machineCode, image, image.functions, sourcePaths[0]);
    if (listed.kind === "placed") {
        return listed;
    }
    const called = image.functions.including(machineCode.findCallTargets(image.code));
    return placeEntryPoints(machineCode, image, called, sourcePaths[0]);
}

const sourcePathSuffix = "/ssl/ssl_lib.cc";
const longestSourcePath = 512;

function findSslLibSourcePaths(strings: MemoryRange[]): NativePointer[] {
    const pattern = [...sourcePathSuffix, "\0"].map(c => c.charCodeAt(0).toString(16).padStart(2, "0")).join(" ");
    return strings.flatMap(range => Memory.scanSync(range.base, range.size, pattern)
        .map(match => startOfString(match.address, range.base)));
}

function startOfString(address: NativePointer, rangeStart: NativePointer): NativePointer {
    let start = address;
    for (let i = 0; i !== longestSourcePath && start.compare(rangeStart) > 0; i++) {
        if (start.sub(1).readU8() === 0) {
            break;
        }
        start = start.sub(1);
    }
    return start;
}

function placeEntryPoints(machineCode: MachineCode, image: ExecutableImage, table: FunctionTable, sourcePath: NativePointer): BoringSslLocation {
    const functions = findErrorReportingFunctions(machineCode, image, table, sourcePath);
    try {
        return { kind: "placed", entryPoints: identifyEntryPoints(machineCode, image.code, table, functions) };
    } catch (e) {
        if (e instanceof UnrecognizedCode) {
            return { kind: "unplaced", reason: e.message };
        }
        throw e;
    }
}

const sslLibrary = 16;

export function findErrorReportingFunctions(
    machineCode: MachineCode,
    image: ExecutableImage,
    functions: FunctionTable,
    sourcePath: NativePointer,
): ErrorReportingFunction[] {
    const found = new Map<string, ErrorReportingFunction>();
    for (const call of machineCode.findCallsPassing(image.code, sourcePath)) {
        const library = call.constants.get(0);
        const reason = call.constants.get(call.argument - 1);
        const extent = functions.functionContaining(call.site);
        if (library !== sslLibrary || reason === undefined || extent === null) {
            continue;
        }
        const key = extent.start.toString();
        let entry = found.get(key);
        if (entry === undefined) {
            entry = { extent, reasons: new Set(), reporters: new Set() };
            found.set(key, entry);
        }
        entry.reasons.add(reason);
        entry.reporters.add(call.callee.toString());
    }
    return [...found.values()];
}

const reasons = {
    mallocFailure: 65,
    shouldNotHaveBeenCalled: 66,
    internalError: 68,
    badHelloRequest: 110,
    badLength: 111,
    connectionTypeNotSet: 134,
    noRenegotiation: 182,
    nullSslContext: 185,
    protocolIsShutdown: 194,
    invalidServerName: 213,
    contextHasNoDefaultVersion: 214,
    handshakeFailure: 215,
    uninitialized: 226,
};

const doHandshakeReasons = [reasons.connectionTypeNotSet];
const writeReasons = [reasons.shouldNotHaveBeenCalled, reasons.uninitialized, reasons.handshakeFailure, reasons.badLength, reasons.protocolIsShutdown];
const readCoreReasons = [
    reasons.shouldNotHaveBeenCalled,
    reasons.uninitialized,
    reasons.handshakeFailure,
    reasons.badHelloRequest,
    reasons.noRenegotiation,
    reasons.internalError,
];
const readReasons = [reasons.shouldNotHaveBeenCalled];
const newSessionReasons = [reasons.nullSslContext, reasons.contextHasNoDefaultVersion, reasons.mallocFailure];
const setHostNameReasons = [reasons.invalidServerName, reasons.mallocFailure];

class UnrecognizedCode extends Error {
}

function identifyEntryPoints(
    machineCode: MachineCode,
    code: MemoryRange[],
    table: FunctionTable,
    functions: ErrorReportingFunction[],
): BoringSslEntryPoints {
    const doHandshake = onlyOne("SSL_do_handshake", functions, f => f.reasons.has(reasons.connectionTypeNotSet));
    expectReasonsWithin("SSL_do_handshake", doHandshake, doHandshakeReasons);

    const handshakeCallers = functions.filter(f => f !== doHandshake && calls(machineCode, f, doHandshake));
    const write = onlyOne("SSL_write", handshakeCallers, f => reportsAll(f, [reasons.uninitialized, reasons.handshakeFailure])
        && (f.reasons.has(reasons.badLength) || f.reasons.has(reasons.protocolIsShutdown)));
    expectReasonsWithin("SSL_write", write, writeReasons);

    const readCore = onlyOne("ssl_read_impl", handshakeCallers, f => f !== write
        && reportsAll(f, [reasons.uninitialized, reasons.handshakeFailure]));
    expectReasonsWithin("ssl_read_impl", readCore, readCoreReasons);

    const readOrPeek = readCore.reasons.has(reasons.shouldNotHaveBeenCalled)
        ? readCore
        : readAmong(machineCode, functions.filter(f => reportsOnly(f, readReasons) && calls(machineCode, f, readCore)));

    const reporters = new Set([doHandshake, write, readCore, readOrPeek].flatMap(f => [...f.reporters]));
    if (reporters.size !== 1) {
        throw new UnrecognizedCode(`its errors go through ${reporters.size} functions`);
    }

    return {
        read: readAbovePeek(machineCode, code, table, readOrPeek.extent.start) ?? readOrPeek.extent.start,
        write: write.extent.start,
        doHandshake: doHandshake.extent.start,
        newSession: optionalOne(functions, f => f.reasons.has(reasons.nullSslContext), newSessionReasons),
        setHostName: optionalOne(functions, f => f.reasons.has(reasons.invalidServerName), setHostNameReasons),
    };
}

function onlyOne(
    name: string,
    candidates: ErrorReportingFunction[],
    predicate: (f: ErrorReportingFunction) => boolean,
): ErrorReportingFunction {
    const matches = candidates.filter(predicate);
    if (matches.length !== 1) {
        throw new UnrecognizedCode(`${matches.length} candidates for ${name}`);
    }
    return matches[0];
}

function calls(machineCode: MachineCode, caller: ErrorReportingFunction, callee: ErrorReportingFunction): boolean {
    return machineCode.callees(caller.extent).some(target => target.equals(callee.extent.start));
}

function reportsAll(f: ErrorReportingFunction, expected: number[]): boolean {
    return expected.every(reason => f.reasons.has(reason));
}

function expectReasonsWithin(name: string, f: ErrorReportingFunction, allowed: number[]): void {
    if (!reportsOnly(f, allowed)) {
        throw new UnrecognizedCode(`${name} reports unexpected errors`);
    }
}

function readAmong(machineCode: MachineCode, candidates: ErrorReportingFunction[]): ErrorReportingFunction {
    if (candidates.length === 1) {
        return candidates[0];
    }
    if (candidates.length === 2) {
        const [first, second] = candidates.map(f => new Set(machineCode.callees(f.extent).map(target => target.toString())));
        if (includesMore(first, second)) {
            return candidates[0];
        }
        if (includesMore(second, first)) {
            return candidates[1];
        }
    }
    throw new UnrecognizedCode(`${candidates.length} candidates for SSL_read`);
}

function includesMore(larger: Set<string>, smaller: Set<string>): boolean {
    return larger.size > smaller.size && [...smaller].every(callee => larger.has(callee));
}

const sslReadArgumentCount = 3;

function readAbovePeek(machineCode: MachineCode, code: MemoryRange[], table: FunctionTable, peek: NativePointer): NativePointer | null {
    const forwardingCallers = new Set(machineCode.findCallsTo(code, peek).flatMap(site => {
        const caller = table.functionContaining(site);
        return (caller !== null && machineCode.passesOwnArguments(caller, site, sslReadArgumentCount)) ? [caller.start.toString()] : [];
    }));
    if (forwardingCallers.size > 1) {
        throw new UnrecognizedCode(`${forwardingCallers.size} candidates for SSL_read`);
    }
    const [read] = forwardingCallers;
    return (read !== undefined) ? ptr(read) : null;
}

function optionalOne(
    candidates: ErrorReportingFunction[],
    predicate: (f: ErrorReportingFunction) => boolean,
    allowed: number[],
): NativePointer | null {
    const matches = candidates.filter(predicate);
    return (matches.length === 1 && reportsOnly(matches[0], allowed)) ? matches[0].extent.start : null;
}

function reportsOnly(f: ErrorReportingFunction, allowed: number[]): boolean {
    return [...f.reasons].every(reason => allowed.includes(reason));
}
