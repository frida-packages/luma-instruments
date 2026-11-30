import Java from "frida-java-bridge";

export interface SessionEndpoints {
    local: SocketEndpointAddress;
    remote: SocketEndpointAddress;
}

export class ConscryptSockets {
    readonly #endpoints = new Map<string, SessionEndpoints>();
    readonly #hooked: Java.Method[] = [];

    static open(): ConscryptSockets | null {
        return Java.available ? new ConscryptSockets() : null;
    }

    constructor() {
        Java.perform(() => {
            this.#followEngineSockets();
        });
    }

    endpointsOf(session: NativePointer): SessionEndpoints | null {
        return this.#endpoints.get(session.toString()) ?? null;
    }

    forget(session: NativePointer): void {
        this.#endpoints.delete(session.toString());
    }

    dispose(): void {
        Java.perform(() => {
            for (const method of this.#hooked) {
                method.implementation = null;
            }
        });
    }

    #followEngineSockets(): void {
        const endpoints = this.#endpoints;
        const record = (socket: Java.Wrapper) => {
            endpoints.set(pointerFromLong(socket.engine.value.ssl.value.ssl.value).toString(), socketEndpoints(socket));
        };

        const startHandshake = Java.use(engineSocketClass).startHandshake;
        startHandshake.implementation = function () {
            record(this);
            return this.startHandshake();
        };
        this.#hooked.push(startHandshake);

        Java.choose(engineSocketClass, {
            onMatch(socket) {
                if (socket.isConnected()) {
                    record(socket);
                }
            },
            onComplete() {
            },
        });
    }
}

const engineSocketClass = "com.android.org.conscrypt.ConscryptEngineSocket";

function socketEndpoints(socket: Java.Wrapper): SessionEndpoints {
    return {
        local: { ip: socket.getLocalAddress().getHostAddress(), port: socket.getLocalPort() },
        remote: { ip: socket.getInetAddress().getHostAddress(), port: socket.getPort() },
    };
}

function pointerFromLong(value: Int64): NativePointer {
    const slot = Memory.alloc(Process.pointerSize);
    slot.writeS64(value);
    return slot.readPointer();
}
