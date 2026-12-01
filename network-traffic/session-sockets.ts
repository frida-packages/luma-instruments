export interface SocketEndpoints {
    local: SocketEndpointAddress | null;
    remote: SocketEndpointAddress | null;
}

export class SessionSockets {
    readonly listeners: InvocationListener[] = [];
    readonly #sessionsInCall = new Map<ThreadId, NativePointer>();
    readonly #endpoints = new Map<string, SocketEndpoints>();

    constructor(sessionCalls: NativePointer[]) {
        for (const target of sessionCalls) {
            this.listeners.push(this.#watchSessionCall(target));
        }
        for (const target of exportsNamed(socketTransferNames)) {
            this.listeners.push(this.#watchSocketTransfer(target));
        }
    }

    endpointsOf(session: NativePointer): SocketEndpoints | null {
        return this.#endpoints.get(session.toString()) ?? null;
    }

    forget(session: NativePointer): void {
        this.#endpoints.delete(session.toString());
    }

    #watchSessionCall(target: NativePointer): InvocationListener {
        const sessionsInCall = this.#sessionsInCall;
        return Interceptor.attach(target, {
            onEnter(args) {
                this.outermost = !sessionsInCall.has(this.threadId);
                if (this.outermost) {
                    sessionsInCall.set(this.threadId, args[0]);
                }
            },
            onLeave() {
                if (this.outermost) {
                    sessionsInCall.delete(this.threadId);
                }
            },
        });
    }

    #watchSocketTransfer(target: NativePointer): InvocationListener {
        const sockets = this;
        return Interceptor.attach(target, {
            onEnter(args) {
                const session = sockets.#sessionsInCall.get(this.threadId);
                if (session !== undefined) {
                    sockets.#bind(session, args[0].toInt32());
                }
            },
        });
    }

    #bind(session: NativePointer, handle: number): void {
        const key = session.toString();
        if (this.#endpoints.has(key) || Socket.type(handle) === null) {
            return;
        }
        this.#endpoints.set(key, endpointsOf(handle));
    }
}

function endpointsOf(handle: number): SocketEndpoints {
    return { local: Socket.localAddress(handle), remote: Socket.peerAddress(handle) };
}

const socketTransferNames = ["read", "recv", "recvfrom", "write", "send", "sendto"];

function exportsNamed(names: string[]): NativePointer[] {
    const addresses = names.flatMap(name => {
        const address = Module.findGlobalExportByName(name);
        return (address !== null) ? [address.toString()] : [];
    });
    return [...new Set(addresses)].map(address => ptr(address));
}
