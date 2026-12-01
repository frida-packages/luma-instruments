/// <reference path="./instrument-typings.d.ts" />

import { locateChromiumQuic } from "../../network-traffic/chromium-quic.js";
import { FunctionTables } from "../../network-traffic/code-recognition.js";
import { readExecutableImage } from "../../network-traffic/executable-image.js";
import { instrument } from "../../network-traffic/main.js";
import { locateStaticBoringSsl } from "../../network-traffic/static-boringssl.js";

const defaultSettings: CustomInstrumentSettingMap = {
    capturePayloads: true,
    chunkLimit: 4096,
};

const ctx = {
    openStream({ label, details, protocol, local, remote }: CustomInstrumentStreamOptions) {
        const declared = (protocol !== undefined) ? ` as ${protocol}` : "";
        const endpoints = ` from ${render(local ?? null)} to ${render(remote ?? null)}`;
        console.log(`openStream ${render(label)}${declared}${endpoints}${details !== undefined ? ` ${render(details)}` : ""}`);
        const transfer = (direction: "sent" | "received") => (bytes: ArrayBuffer, options: CustomInstrumentStreamTransfer = {}) => {
            const shown = Object.entries(options).filter(([, value]) => value !== undefined);
            const rendered = (shown.length !== 0) ? `, ${render(Object.fromEntries(shown))}` : "";
            console.log(`stream ${render(label)}.${direction}(${render(bytes)}${rendered})`);
            send({ chunk: direction }, bytes);
        };
        return {
            sent: transfer("sent"),
            received: transfer("received"),
            update: (changes: CustomInstrumentStreamUpdate) => {
                console.log(`stream ${render(label)}.update(${render(changes)})`);
                label = changes.label ?? label;
            },
            close: () => console.log(`stream ${render(label)}.close()`),
        };
    },
    widget(id: string) {
        return new Proxy({}, {
            get(_target, method: string) {
                return (...args: unknown[]) => console.log(`widget ${id}.${method}(${args.map(render).join(", ")})`);
            },
        });
    },
} as unknown as CustomInstrumentContext;

const actionRespond: CustomInstrumentActionResponder = {
    file: () => {
        throw new Error("Network Traffic offered a file");
    },
    show: child => console.log(`respond.show ${child?.id ?? "page"}`),
};

const hookableExports = [
    "SSL_read",
    "SSL_read_ex",
    "SSL_write",
    "SSL_write_ex",
    "SSL_do_handshake",
    "SSL_free",
    "nw_connection_send",
    "nw_connection_receive",
    "nw_connection_receive_with_context",
    "nw_connection_receive_message",
    "nw_connection_receive_message_with_context",
    "nw_connection_receive_multiple",
    "nw_connection_group_set_receive_handler",
];
const hookableFunctions = findHookableFunctions();
const pristinePrologues = snapshotPrologues();
const handle = await instrument.create(ctx, { settings: defaultSettings }, {});

rpc.exports = {
    async configure(settings: CustomInstrumentSettingMap) {
        await handle.updateConfig?.({ settings });
    },
    async clear(widget: "sent" | "received" | "connections") {
        await handle.onAction!({ widget, action: "clear" }, actionRespond);
    },
    async dispose() {
        await handle.dispose?.();
        Interceptor.flush();
        const current = snapshotPrologues();
        for (const [name, bytes] of pristinePrologues) {
            console.log(`prologue ${name} ${current.get(name) === bytes ? "restored" : "CHANGED"}`);
        }
    },
};

function findHookableFunctions(): Map<string, NativePointer> {
    const functions = new Map<string, NativePointer>();
    for (const module of Process.enumerateModules()) {
        for (const name of hookableExports) {
            const address = module.findExportByName(name);
            if (address !== null) {
                functions.set(`${module.name}!${name}`, address);
            }
        }
        for (const [name, address] of staticEntryPoints(module)) {
            functions.set(`${module.name}!${name}`, address);
        }
    }
    return functions;
}

function staticEntryPoints(module: Module): [string, NativePointer][] {
    const bundled = !module.path.startsWith("/System/") && !module.path.startsWith("/usr/lib/");
    const image = (bundled && module.findExportByName("SSL_read") === null) ? readExecutableImage(module.base) : null;
    if (image === null) {
        return [];
    }
    const tables = FunctionTables.of(image);
    return [locateStaticBoringSsl(image, tables), locateChromiumQuic(image, tables)]
        .flatMap(location => (location.kind === "placed") ? Object.entries(location.entryPoints) : [])
        .filter((entry): entry is [string, NativePointer] => entry[1] !== null)
        .map(([name, address]) => [`static ${name}`, address]);
}

function snapshotPrologues(): Map<string, string> {
    return new Map([...hookableFunctions].map(([name, address]) => [name, hexOf(address.readByteArray(16)!)]));
}

function hexOf(bytes: ArrayBuffer): string {
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

function render(value: unknown): string {
    return JSON.stringify(value, (_key, field) => field instanceof ArrayBuffer ? preview(field) : field);
}

function preview(bytes: ArrayBuffer): string {
    const text = Array.from(new Uint8Array(bytes), byte => byte >= 0x20 && byte < 0x7f ? String.fromCharCode(byte) : ".").join("");
    return `<${bytes.byteLength} bytes, sha256 ${Checksum.compute("sha256", bytes)}: ${text.slice(0, 96)}>`;
}
