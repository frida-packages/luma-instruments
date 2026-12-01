import { ChromiumQuicStreams, locateChromiumQuic, type ChromiumQuicEntryPoints, type HostNameOf } from "./chromium-quic.js";
import { FunctionTables, type Placement } from "./code-recognition.js";
import { ConscryptSockets } from "./conscrypt-sockets.js";
import { readExecutableImage } from "./executable-image.js";
import { NetworkFrameworkTap } from "./network-framework.js";
import { SessionSockets } from "./session-sockets.js";
import { learnHostNameOffset, locateStaticBoringSsl, type BoringSslEntryPoints } from "./static-boringssl.js";

export type Direction = "sent" | "received";

export interface TlsTrafficObserver {
    onSessionsTracked(library: TlsLibrary): void;
    onCreate(session: NativePointer): void;
    onHandshake(session: NativePointer, library: TlsLibrary): void;
    onData(
        session: NativePointer,
        library: TlsLibrary,
        direction: Direction,
        data: NativePointer,
        length: number,
        channel?: number,
        start?: CustomInstrumentStreamLaneStart,
    ): void;
    onFree(session: NativePointer): void;
    onLibrary(report: LibraryReport): void;
}

export interface TlsLibrary {
    name: string;
    webSocketPayloads: "framed" | "unframed";
    describe(session: NativePointer): SessionDetails;
}

export interface LibraryReport {
    module: string;
    backend: string;
    status: string;
}

export interface SessionDetails {
    serverName: string | null;
    version: string | null;
    cipher: string | null;
    alpn: string | null;
    local: SocketEndpointAddress | null;
    remote: SocketEndpointAddress | null;
    complete: boolean;
}

export interface TlsLibraryWatch {
    dispose(): void;
}

export function watchTlsLibraries(observer: TlsTrafficObserver): TlsLibraryWatch {
    const conscryptSockets = ConscryptSockets.open();
    const interceptor = new TlsInterceptor(observer, conscryptSockets);
    const moduleObserver = Process.attachModuleObserver({
        onAdded(module) {
            interceptor.hook(module);
        },
        onRemoved(module) {
            interceptor.unhook(module);
        },
    });

    return {
        dispose() {
            moduleObserver.detach();
            interceptor.unhookAll();
            conscryptSockets?.dispose();
        },
    };
}

interface HookedModule {
    listeners: InvocationListener[];
    functions: string[];
}

type TransferredLength = (retval: InvocationReturnValue, lengthStore: NativePointer) => number;
type SessionOf = (threadId: ThreadId, argument: NativePointer) => NativePointer;

class TlsInterceptor {
    readonly #observer: TlsTrafficObserver;
    readonly #conscryptSockets: ConscryptSockets | null;
    readonly #hookedModules = new Map<string, HookedModule>();
    readonly #claimedFunctions = new Set<string>();
    readonly #threadsInTransfer = new Set<ThreadId>();
    #networkFramework: NetworkFrameworkTap | null = null;

    constructor(observer: TlsTrafficObserver, conscryptSockets: ConscryptSockets | null) {
        this.#observer = observer;
        this.#conscryptSockets = conscryptSockets;
    }

    hook(module: Module): void {
        if (isNetworkFramework(module)) {
            this.#networkFramework = new NetworkFrameworkTap(module, this.#observer);
            return;
        }
        if (module.path === networkFrameworkTlsPath) {
            this.#observer.onLibrary({ module: module.name, backend: exportedBackend, status: networkFrameworkTlsStatus });
            return;
        }
        const read = module.findExportByName("SSL_read");
        const write = module.findExportByName("SSL_write");
        if (read !== null && write !== null) {
            this.#hookExports(module, read, write);
        } else if (mayCarryStaticBoringSsl(module)) {
            this.#hookStaticBoringSsl(module);
        }
    }

    unhook(module: Module): void {
        const hooked = this.#hookedModules.get(module.path);
        if (hooked === undefined) {
            return;
        }
        this.#release(hooked);
        this.#hookedModules.delete(module.path);
    }

    unhookAll(): void {
        for (const hooked of this.#hookedModules.values()) {
            this.#release(hooked);
        }
        this.#hookedModules.clear();
        this.#networkFramework?.dispose();
    }

    #hookExports(module: Module, read: NativePointer, write: NativePointer): void {
        const library = openTlsLibrary(module, this.#conscryptSockets);
        const hooked: HookedModule = { listeners: [], functions: [] };
        this.#attachTransfer(hooked, read, library, "received", returnedLength);
        this.#attachTransfer(hooked, module.findExportByName("SSL_read_ex"), library, "received", storedLength);
        this.#attachTransfer(hooked, write, library, "sent", returnedLength);
        this.#attachTransfer(hooked, module.findExportByName("SSL_write_ex"), library, "sent", storedLength);
        this.#attachHandshake(hooked, module.findExportByName("SSL_do_handshake"), library);
        this.#attachSessionCreation(hooked, module.findExportByName("SSL_new"), library, () => {});
        this.#attachFree(hooked, module.findExportByName("SSL_free"));
        this.#hookedModules.set(module.path, hooked);
        this.#observer.onLibrary({ module: module.name, backend: exportedBackend, status: "Hooked" });
    }

    #hookStaticBoringSsl(module: Module): void {
        const image = readExecutableImage(module.base);
        if (image === null) {
            return;
        }
        const tables = FunctionTables.of(image);
        const boringSsl = locateStaticBoringSsl(image, tables);
        if (boringSsl.kind === "absent") {
            return;
        }
        const hooked: HookedModule = { listeners: [], functions: [] };
        this.#hookedModules.set(module.path, hooked);
        const quic = locateChromiumQuic(image, tables);
        const setHostName = (boringSsl.kind === "placed") ? boringSsl.entryPoints.setHostName : null;
        const hostNameOffset = (setHostName !== null) ? learnHostNameOffset(setHostName) : null;
        const hostNameOf = hostNameReader(hostNameOffset);
        const streams = (quic.kind === "placed") ? this.#hookChromiumQuic(module, hooked, quic.entryPoints, hostNameOf) : null;

        const status = (boringSsl.kind === "placed")
            ? this.#hookEntryPoints(module, hooked, boringSsl.entryPoints, hostNameOffset, streams)
            : `Not hooked: ${boringSsl.reason}`;
        this.#observer.onLibrary({ module: module.name, backend: staticBackend, status });
        if (quic.kind !== "absent") {
            this.#observer.onLibrary({ module: module.name, backend: chromiumQuicBackend, status: placementStatus(quic, () => "Hooked") });
        }
    }

    #hookChromiumQuic(
        module: Module,
        hooked: HookedModule,
        entryPoints: ChromiumQuicEntryPoints,
        hostNameOf: HostNameOf,
    ): ChromiumQuicStreams {
        const streams = new ChromiumQuicStreams(module, this.#observer, hostNameOf);
        this.#attach(hooked, entryPoints.processFrames, streams.processFrames);
        this.#attach(hooked, entryPoints.deliverStreamFrame, streams.deliverStreamFrame);
        this.#attach(hooked, entryPoints.appendStreamFrame, streams.appendStreamFrame);
        return streams;
    }

    #hookEntryPoints(
        module: Module,
        hooked: HookedModule,
        entryPoints: BoringSslEntryPoints,
        hostNameOffset: number | null,
        streams: ChromiumQuicStreams | null,
    ): string {
        const sockets = new SessionSockets([entryPoints.readCore, entryPoints.write, entryPoints.doHandshake]);
        hooked.listeners.push(...sockets.listeners);
        const library = staticBoringSslLibrary(module, hostNameReader(hostNameOffset), sockets);
        const readSessions = this.#watchReadSessions(hooked, entryPoints.readCore);
        this.#attachTransfer(hooked, entryPoints.read, library, "received", returnedLength, readSessions);
        this.#attachTransfer(hooked, entryPoints.write, library, "sent", returnedLength);
        this.#attachHandshake(hooked, entryPoints.doHandshake, library, streams);
        this.#attachSessionCreation(hooked, entryPoints.newSession, library, session => sockets.forget(session));
        return placedStatus(entryPoints, hostNameOffset);
    }

    #watchReadSessions(hooked: HookedModule, readCore: NativePointer): SessionOf {
        const sessions = new Map<ThreadId, NativePointer>();
        this.#attach(hooked, readCore, {
            onEnter(args) {
                sessions.set(this.threadId, args[0]);
            },
        });
        return (threadId, argument) => {
            const session = sessions.get(threadId) ?? argument;
            sessions.delete(threadId);
            return session;
        };
    }

    #attachTransfer(
        hooked: HookedModule,
        target: NativePointer | null,
        library: TlsLibrary,
        direction: Direction,
        transferred: TransferredLength,
        sessionOf: SessionOf = sessionArgument,
    ): void {
        const observer = this.#observer;
        const threadsInTransfer = this.#threadsInTransfer;
        this.#attach(hooked, target, {
            onEnter(args) {
                this.outermost = !threadsInTransfer.has(this.threadId);
                if (!this.outermost) {
                    return;
                }
                threadsInTransfer.add(this.threadId);
                this.session = args[0];
                this.data = args[1];
                this.lengthStore = args[3];
            },
            onLeave(retval) {
                if (!this.outermost) {
                    return;
                }
                threadsInTransfer.delete(this.threadId);
                const length = transferred(retval, this.lengthStore);
                if (length > 0) {
                    observer.onData(sessionOf(this.threadId, this.session), library, direction, this.data, length);
                }
            },
        });
    }

    #attachHandshake(
        hooked: HookedModule,
        target: NativePointer | null,
        library: TlsLibrary,
        quicStreams: ChromiumQuicStreams | null = null,
    ): void {
        const observer = this.#observer;
        this.#attach(hooked, target, {
            onEnter(args) {
                this.session = args[0];
                this.carriesQuic = quicStreams?.claimsHandshake(this.threadId, args[0]) ?? false;
            },
            onLeave(retval) {
                if (retval.toInt32() === 1 && !this.carriesQuic) {
                    observer.onHandshake(this.session, library);
                }
            },
        });
    }

    #attachSessionCreation(
        hooked: HookedModule,
        target: NativePointer | null,
        library: TlsLibrary,
        forgetSession: (session: NativePointer) => void,
    ): void {
        if (target === null) {
            return;
        }
        const observer = this.#observer;
        this.#attach(hooked, target, {
            onLeave(retval) {
                forgetSession(retval);
                observer.onCreate(retval);
            },
        });
        observer.onSessionsTracked(library);
    }

    #attachFree(hooked: HookedModule, target: NativePointer | null): void {
        const observer = this.#observer;
        const conscryptSockets = this.#conscryptSockets;
        this.#attach(hooked, target, {
            onEnter(args) {
                observer.onFree(args[0]);
                conscryptSockets?.forget(args[0]);
            },
        });
    }

    #attach(hooked: HookedModule, target: NativePointer | null, callbacks: ScriptInvocationListenerCallbacks): void {
        if (target === null || this.#claimedFunctions.has(target.toString())) {
            return;
        }
        this.#claimedFunctions.add(target.toString());
        hooked.functions.push(target.toString());
        hooked.listeners.push(Interceptor.attach(target, callbacks));
    }

    #release(hooked: HookedModule): void {
        for (const listener of hooked.listeners) {
            listener.detach();
        }
        for (const target of hooked.functions) {
            this.#claimedFunctions.delete(target);
        }
    }
}

const networkFrameworkFolder = "/System/Library/Frameworks/Network.framework/";
const networkFrameworkTlsPath = "/usr/lib/libboringssl.dylib";
const exportedBackend = "Exported SSL_read and SSL_write";
const networkFrameworkTlsStatus = "Not hooked: Network.framework's own, captured there";
const systemModulePrefixes = (Process.platform === "darwin") ? ["/System/", "/usr/lib/"] : ["/system/", "/apex/", "/vendor/"];

function isNetworkFramework(module: Module): boolean {
    return module.name === "Network" && module.path.startsWith(networkFrameworkFolder);
}

const platformCronetPath = "/apex/com.android.tethering/lib64/libhttpengine.so";

function mayCarryStaticBoringSsl(module: Module): boolean {
    return module.path === platformCronetPath || !systemModulePrefixes.some(prefix => module.path.startsWith(prefix));
}

const hostNameType = 0;

function openTlsLibrary(module: Module, conscryptSockets: ConscryptSockets | null): TlsLibrary {
    const serverName = exportedFunction(module, "SSL_get_servername", "pointer", ["pointer", "int"]);
    const protocolVersion = exportedFunction(module, "SSL_version", "int", ["pointer"]);
    const currentCipher = exportedFunction(module, "SSL_get_current_cipher", "pointer", ["pointer"]);
    const cipherName = exportedFunction(module, "SSL_CIPHER_get_name", "pointer", ["pointer"]);
    const selectedAlpn = exportedFunction(module, "SSL_get0_alpn_selected", "void", ["pointer", "pointer", "pointer"]);
    const socketHandle = exportedFunction(module, "SSL_get_fd", "int", ["pointer"]);

    return {
        name: module.name,
        webSocketPayloads: "framed",
        describe(session) {
            const cipher = currentCipher?.(session);
            const negotiated = cipher !== undefined && !cipher.isNull();
            const handle = socketHandle?.(session) ?? -1;
            const endpoints = (handle !== -1)
                ? { local: Socket.localAddress(handle), remote: Socket.peerAddress(handle) }
                : conscryptSockets?.endpointsOf(session) ?? null;
            return {
                serverName: stringAt(serverName?.(session, hostNameType)),
                version: negotiated ? versionName(protocolVersion?.(session)) : null,
                cipher: negotiated ? stringAt(cipherName?.(cipher)) : null,
                alpn: selectedAlpn !== null ? alpnProtocol(selectedAlpn, session) : null,
                local: endpoints?.local ?? null,
                remote: endpoints?.remote ?? null,
                complete: negotiated || currentCipher === null,
            };
        },
    };
}

function exportedFunction<R extends NativeFunctionReturnType, A extends NativeFunctionArgumentType[] | []>(
    module: Module,
    name: string,
    retType: R,
    argTypes: A,
) {
    const address = module.findExportByName(name);
    return address !== null ? new NativeFunction(address, retType, argTypes) : null;
}

function stringAt(address: NativePointer | undefined): string | null {
    return address === undefined || address.isNull() ? null : address.readUtf8String();
}

const versionNames = new Map([
    [0x0300, "SSL 3.0"],
    [0x0301, "TLS 1.0"],
    [0x0302, "TLS 1.1"],
    [0x0303, "TLS 1.2"],
    [0x0304, "TLS 1.3"],
    [0xfeff, "DTLS 1.0"],
    [0xfefd, "DTLS 1.2"],
    [0xfefc, "DTLS 1.3"],
    [0x0001, "QUIC"],
]);

export function versionName(version: number | undefined): string | null {
    if (version === undefined) {
        return null;
    }
    return versionNames.get(version) ?? `0x${version.toString(16)}`;
}

type AlpnGetter = NativeFunction<void, [NativePointerValue, NativePointerValue, NativePointerValue]>;

function alpnProtocol(selectedAlpn: AlpnGetter, session: NativePointer): string | null {
    const protocol = Memory.alloc(Process.pointerSize);
    const length = Memory.alloc(4);
    selectedAlpn(session, protocol, length);
    const byteLength = length.readU32();
    return byteLength !== 0 ? protocol.readPointer().readUtf8String(byteLength) : null;
}

const staticBackend = "Static BoringSSL, found by its error reports";
const chromiumQuicBackend = "Chromium's QUIC, found by its error messages";

function placementStatus<T>(placement: Placement<T>, describePlaced: (entryPoints: T) => string): string {
    return (placement.kind === "placed") ? describePlaced(placement.entryPoints) : `Not hooked: ${placement.reason}`;
}

function placedStatus(entryPoints: BoringSslEntryPoints, hostNameOffset: number | null): string {
    const hooked = [
        "SSL_read",
        "SSL_write",
        "SSL_do_handshake",
        ...(entryPoints.newSession !== null ? ["SSL_new"] : []),
    ];
    const hostNames = (hostNameOffset !== null) ? "reading host names from sessions" : "host names unknown";
    return `Hooked ${hooked.join(", ")}; ${hostNames}`;
}

function hostNameReader(hostNameOffset: number | null): HostNameOf {
    return (hostNameOffset !== null) ? session => stringAt(session.add(hostNameOffset).readPointer()) : () => null;
}

function staticBoringSslLibrary(module: Module, hostNameOf: HostNameOf, sockets: SessionSockets): TlsLibrary {
    return {
        name: module.name,
        webSocketPayloads: "framed",
        describe(session) {
            const endpoints = sockets.endpointsOf(session);
            return {
                serverName: hostNameOf(session),
                version: null,
                cipher: null,
                alpn: null,
                local: endpoints?.local ?? null,
                remote: endpoints?.remote ?? null,
                complete: endpoints !== null,
            };
        },
    };
}

function sessionArgument(threadId: ThreadId, argument: NativePointer): NativePointer {
    return argument;
}

function returnedLength(retval: InvocationReturnValue): number {
    return retval.toInt32();
}

function storedLength(retval: InvocationReturnValue, lengthStore: NativePointer): number {
    return retval.toInt32() === 1 ? lengthStore.readPointer().toUInt32() : 0;
}
