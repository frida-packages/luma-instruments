import type { ExecutableImage, FunctionTable } from "./executable-image.js";
import { machineCodeFor, type MachineCode } from "./machine-code.js";

export type Placement<T> =
    | { kind: "placed"; entryPoints: T }
    | { kind: "unplaced"; reason: string };

export class FunctionTables {
    readonly image: ExecutableImage;
    readonly machineCode: MachineCode;
    readonly listed: FunctionTable;
    #called: FunctionTable | null = null;

    static of(image: ExecutableImage): FunctionTables | null {
        return (image.functions !== null) ? new FunctionTables(image, image.functions) : null;
    }

    constructor(image: ExecutableImage, listed: FunctionTable) {
        this.image = image;
        this.machineCode = machineCodeFor(image.architecture);
        this.listed = listed;
    }

    place<T>(placeWith: (table: FunctionTable) => Placement<T>): Placement<T> {
        if (this.listed.mergesNeighbors) {
            return placeWith(this.#calledTable());
        }
        const placed = placeWith(this.listed);
        return (placed.kind === "placed") ? placed : placeWith(this.#calledTable());
    }

    #calledTable(): FunctionTable {
        this.#called ??= this.listed.including(this.machineCode.findCallTargets(this.image.code, this.listed.base));
        return this.#called;
    }
}

export class UnrecognizedCode extends Error {
}

export function placeUnlessUnrecognized<T>(identify: () => T): Placement<T> {
    try {
        return { kind: "placed", entryPoints: identify() };
    } catch (e) {
        if (e instanceof UnrecognizedCode) {
            return { kind: "unplaced", reason: e.message };
        }
        throw e;
    }
}

export function findStrings(image: ExecutableImage, text: string): NativePointer[] {
    const pattern = nulTerminatedPattern(text);
    return image.strings.flatMap(range => Memory.scanSync(range.base, range.size, pattern).map(match => match.address));
}

export function nulTerminatedPattern(text: string): string {
    return [...text, "\0"].map(c => c.charCodeAt(0).toString(16).padStart(2, "0")).join(" ");
}
