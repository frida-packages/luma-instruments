import type { BlockRuntime } from "./block.js";
import { versionName, type SessionDetails } from "./tls-libraries.js";

export type ConnectionTransport =
    | { kind: "unmultiplexed" }
    | { kind: "multiplexed"; quic: NativePointer }
    | { kind: "quic-stream"; group: string; streamId: number };

export interface QuicStream {
    id: number;
    metadata: NativePointer;
}

export interface GroupStream {
    group: string;
    streamId: number;
}

type NetworkFunctions = ReturnType<typeof bindNetworkFunctions>;

const NW_ENDPOINT_TYPE_ADDRESS = 1;
const NW_ENDPOINT_TYPE_HOST = 2;
const AF_UNIX = 1;
const sockaddrFamilyOffset = 1;
const sockaddrPathOffset = 2;
const noStream = uint64("0xffffffffffffffff");
const uuidSize = 16;

export class NetworkConnections {
    readonly #nw: NetworkFunctions;
    readonly #applicationProtocolVisitor: NativePointer;
    readonly #applicationProtocolVisits = new Map<ThreadId, (options: NativePointer) => void>();
    readonly #contextMetadataVisitor: NativePointer;
    readonly #contextMetadataVisits = new Map<ThreadId, (metadata: NativePointer) => void>();
    #tlsDefinition: NativePointer | null = null;

    constructor(network: Module, blocks: BlockRuntime) {
        this.#nw = bindNetworkFunctions(network);
        this.#applicationProtocolVisitor = blocks.makeGlobal(new NativeCallback((_block, options) => {
            this.#applicationProtocolVisits.get(Process.getCurrentThreadId())!(options);
            return 1;
        }, "bool", ["pointer", "pointer"]));
        this.#contextMetadataVisitor = blocks.makeGlobal(new NativeCallback((_block, _definition, metadata) => {
            this.#contextMetadataVisits.get(Process.getCurrentThreadId())!(metadata);
            return 1;
        }, "bool", ["pointer", "pointer", "pointer"]));
    }

    transportOf(connection: NativePointer): ConnectionTransport | null {
        const nw = this.#nw;
        const quic = this.#quicDefinitionOf(connection);
        if (quic === null) {
            return { kind: "unmultiplexed" };
        }
        const metadata = nw.copyProtocolMetadata(connection, quic);
        if (metadata.isNull()) {
            nw.release(quic);
            return this.#hasTlsMetadata(connection) ? { kind: "unmultiplexed" } : null;
        }
        const transport: ConnectionTransport = nw.metadataIsQuicStream(metadata)
            ? this.#quicStreamTransport(connection, metadata)
            : { kind: "multiplexed", quic };
        if (transport.kind !== "multiplexed") {
            nw.release(quic);
        }
        nw.release(metadata);
        return transport;
    }

    quicStreamOf(context: NativePointer, quic: NativePointer): QuicStream | undefined {
        const nw = this.#nw;
        const metadata = nw.contextCopyProtocolMetadata(context, quic);
        if (metadata.isNull()) {
            return undefined;
        }
        const stream = nw.metadataIsQuicStream(metadata) ? nw.retain(metadata) : nw.quicConnectionCopyStreamMetadata(metadata);
        nw.release(metadata);
        if (stream.isNull()) {
            return undefined;
        }
        const id = this.#streamIdOf(stream);
        nw.release(stream);
        return (id !== undefined) ? { id, metadata: stream } : undefined;
    }

    describe(connection: NativePointer): SessionDetails {
        const nw = this.#nw;
        const negotiated = this.#securityMetadataOf(connection);
        const hostname = this.#hostnameOf(connection);
        const details: SessionDetails = {
            serverName: (negotiated !== null) ? stringAt(nw.serverName(negotiated)) ?? hostname : hostname,
            version: (negotiated !== null) ? versionName(nw.negotiatedVersion(negotiated)) : null,
            cipher: (negotiated !== null) ? cipherSuiteName(nw.negotiatedCipherSuite(negotiated)) : null,
            alpn: (negotiated !== null) ? stringAt(nw.negotiatedProtocol(negotiated)) : null,
            local: this.#socketAddressOf(nw.copyConnectedLocalEndpoint(connection)),
            remote: this.#socketAddressOf(nw.copyConnectedRemoteEndpoint(connection)),
            complete: negotiated !== null || !this.#expectsSecurity(connection),
        };
        if (negotiated !== null) {
            nw.release(negotiated);
        }
        return details;
    }

    copyConnectionOf(context: NativePointer): NativePointer {
        return this.#nw.contextCopyConnection(context);
    }

    groupStreamOf(connection: NativePointer, message: NativePointer): GroupStream | null {
        const nw = this.#nw;
        let streamId: number | undefined;
        const thread = Process.getCurrentThreadId();
        this.#contextMetadataVisits.set(thread, metadata => {
            if (streamId === undefined && nw.metadataIsQuicStream(metadata)) {
                streamId = this.#streamIdOf(metadata);
            }
        });
        nw.contextForeachProtocolMetadata(message, this.#contextMetadataVisitor);
        this.#contextMetadataVisits.delete(thread);
        return (streamId !== undefined) ? { group: this.#groupOf(connection), streamId } : null;
    }

    retain(object: NativePointer): NativePointer {
        return this.#nw.retain(object);
    }

    release(object: NativePointer): void {
        this.#nw.release(object);
    }

    #hasTlsMetadata(connection: NativePointer): boolean {
        const metadata = this.#nw.copyProtocolMetadata(connection, this.#sharedTlsDefinition());
        if (metadata.isNull()) {
            return false;
        }
        this.#nw.release(metadata);
        return true;
    }

    #quicStreamTransport(connection: NativePointer, metadata: NativePointer): ConnectionTransport {
        return { kind: "quic-stream", group: this.#groupOf(connection), streamId: this.#streamIdOf(metadata)! };
    }

    #groupOf(connection: NativePointer): string {
        const uuid = Memory.alloc(uuidSize);
        this.#nw.groupUuid(connection, uuid);
        return Array.from(new Uint8Array(uuid.readByteArray(uuidSize)!), byte => byte.toString(16).padStart(2, "0")).join("");
    }

    #streamIdOf(stream: NativePointer): number | undefined {
        const id = this.#nw.quicStreamId(stream);
        return id.equals(noStream) ? undefined : id.toNumber();
    }

    #securityMetadataOf(connection: NativePointer): NativePointer | null {
        const nw = this.#nw;
        const quic = this.#quicDefinitionOf(connection);
        const quicMetadata = (quic !== null) ? nw.copyProtocolMetadata(connection, quic) : NULL;
        if (quic !== null) {
            nw.release(quic);
        }
        const tlsMetadata = quicMetadata.isNull() ? nw.copyProtocolMetadata(connection, this.#sharedTlsDefinition()) : NULL;
        const negotiated = !quicMetadata.isNull()
            ? nw.quicCopySecurityMetadata(quicMetadata)
            : !tlsMetadata.isNull() ? nw.tlsCopySecurityMetadata(tlsMetadata) : NULL;
        for (const metadata of [quicMetadata, tlsMetadata]) {
            if (!metadata.isNull()) {
                nw.release(metadata);
            }
        }
        return negotiated.isNull() ? null : negotiated;
    }

    #hostnameOf(connection: NativePointer): string | null {
        const nw = this.#nw;
        const endpoint = nw.copyEndpoint(connection);
        if (endpoint.isNull()) {
            return null;
        }
        const hostname = (nw.endpointType(endpoint) === NW_ENDPOINT_TYPE_HOST) ? stringAt(nw.endpointHostname(endpoint)) : null;
        nw.release(endpoint);
        return hostname;
    }

    #socketAddressOf(endpoint: NativePointer): SocketEndpointAddress | null {
        if (endpoint.isNull()) {
            return null;
        }
        const address = (this.#nw.endpointType(endpoint) === NW_ENDPOINT_TYPE_ADDRESS) ? this.#addressOf(endpoint) : null;
        this.#nw.release(endpoint);
        return address;
    }

    #addressOf(endpoint: NativePointer): SocketEndpointAddress {
        const nw = this.#nw;
        const sockaddr = nw.endpointAddress(endpoint);
        if (sockaddr.add(sockaddrFamilyOffset).readU8() === AF_UNIX) {
            return { path: sockaddr.add(sockaddrPathOffset).readUtf8String()! };
        }
        const text = nw.endpointCopyAddressString(endpoint);
        const ip = text.readUtf8String()!;
        nw.free(text);
        return { ip, port: nw.endpointPort(endpoint) };
    }

    #expectsSecurity(connection: NativePointer): boolean {
        const nw = this.#nw;
        const quic = this.#quicDefinitionOf(connection);
        if (quic !== null) {
            nw.release(quic);
            return true;
        }
        const stack = this.#defaultStackOf(connection);
        if (stack === null) {
            return false;
        }
        let layersTls = false;
        const thread = Process.getCurrentThreadId();
        this.#applicationProtocolVisits.set(thread, options => {
            const definition = nw.optionsCopyDefinition(options);
            layersTls ||= stringAt(nw.definitionIdentifier(definition)) === "tls";
            nw.release(definition);
        });
        nw.iterateApplicationProtocols(stack, this.#applicationProtocolVisitor);
        this.#applicationProtocolVisits.delete(thread);
        nw.release(stack);
        return layersTls;
    }

    #quicDefinitionOf(connection: NativePointer): NativePointer | null {
        const nw = this.#nw;
        const stack = this.#defaultStackOf(connection);
        if (stack === null) {
            return null;
        }
        const transport = nw.copyTransportProtocol(stack);
        nw.release(stack);
        if (transport.isNull()) {
            return null;
        }
        const definition = nw.optionsIsQuic(transport) ? nw.optionsCopyDefinition(transport) : null;
        nw.release(transport);
        return definition;
    }

    #defaultStackOf(connection: NativePointer): NativePointer | null {
        const nw = this.#nw;
        const parameters = nw.copyParameters(connection);
        if (parameters.isNull()) {
            return null;
        }
        const stack = nw.copyDefaultStack(parameters);
        nw.release(parameters);
        return stack;
    }

    #sharedTlsDefinition(): NativePointer {
        this.#tlsDefinition ??= this.#nw.copyTlsDefinition();
        return this.#tlsDefinition;
    }
}

function bindNetworkFunctions(network: Module) {
    const bind = <R extends NativeFunctionReturnType, A extends NativeFunctionArgumentType[] | []>(name: string, retType: R,
        argTypes: A) => new NativeFunction(network.getExportByName(name), retType, argTypes);
    const bindGlobal = <R extends NativeFunctionReturnType, A extends NativeFunctionArgumentType[] | []>(name: string, retType: R,
        argTypes: A) => new NativeFunction(Module.getGlobalExportByName(name), retType, argTypes);
    return {
        retain: bind("nw_retain", "pointer", ["pointer"]),
        release: bind("nw_release", "void", ["pointer"]),
        copyParameters: bind("nw_connection_copy_parameters", "pointer", ["pointer"]),
        copyDefaultStack: bind("nw_parameters_copy_default_protocol_stack", "pointer", ["pointer"]),
        iterateApplicationProtocols: bind("nw_protocol_stack_iterate_application_protocols", "void", ["pointer", "pointer"]),
        copyTransportProtocol: bind("nw_protocol_stack_copy_transport_protocol", "pointer", ["pointer"]),
        optionsIsQuic: bind("nw_protocol_options_is_quic", "bool", ["pointer"]),
        optionsCopyDefinition: bind("nw_protocol_options_copy_definition", "pointer", ["pointer"]),
        definitionIdentifier: bind("nw_protocol_definition_get_identifier", "pointer", ["pointer"]),
        copyTlsDefinition: bind("nw_protocol_copy_tls_definition", "pointer", []),
        copyProtocolMetadata: bind("nw_connection_copy_protocol_metadata", "pointer", ["pointer", "pointer"]),
        contextCopyConnection: bind("nw_content_context_copy_connection", "pointer", ["pointer"]),
        contextForeachProtocolMetadata: bind("nw_content_context_foreach_protocol_metadata", "void", ["pointer", "pointer"]),
        contextCopyProtocolMetadata: bind("nw_content_context_copy_protocol_metadata", "pointer", ["pointer", "pointer"]),
        metadataIsQuicStream: bind("nw_protocol_metadata_is_quic_stream", "bool", ["pointer"]),
        quicConnectionCopyStreamMetadata: bind("nw_quic_connection_copy_stream_metadata", "pointer", ["pointer"]),
        quicStreamId: bind("nw_quic_get_stream_id", "uint64", ["pointer"]),
        quicCopySecurityMetadata: bind("nw_quic_copy_sec_protocol_metadata", "pointer", ["pointer"]),
        tlsCopySecurityMetadata: bind("nw_tls_copy_sec_protocol_metadata", "pointer", ["pointer"]),
        groupUuid: bind("nw_connection_get_group_uuid", "void", ["pointer", "pointer"]),
        copyEndpoint: bind("nw_connection_copy_endpoint", "pointer", ["pointer"]),
        copyConnectedLocalEndpoint: bind("nw_connection_copy_connected_local_endpoint", "pointer", ["pointer"]),
        copyConnectedRemoteEndpoint: bind("nw_connection_copy_connected_remote_endpoint", "pointer", ["pointer"]),
        endpointType: bind("nw_endpoint_get_type", "int", ["pointer"]),
        endpointHostname: bind("nw_endpoint_get_hostname", "pointer", ["pointer"]),
        endpointAddress: bind("nw_endpoint_get_address", "pointer", ["pointer"]),
        endpointCopyAddressString: bind("nw_endpoint_copy_address_string", "pointer", ["pointer"]),
        endpointPort: bind("nw_endpoint_get_port", "uint16", ["pointer"]),
        serverName: bindGlobal("sec_protocol_metadata_get_server_name", "pointer", ["pointer"]),
        negotiatedProtocol: bindGlobal("sec_protocol_metadata_get_negotiated_protocol", "pointer", ["pointer"]),
        negotiatedVersion: bindGlobal("sec_protocol_metadata_get_negotiated_tls_protocol_version", "uint16", ["pointer"]),
        negotiatedCipherSuite: bindGlobal("sec_protocol_metadata_get_negotiated_tls_ciphersuite", "uint16", ["pointer"]),
        free: bindGlobal("free", "void", ["pointer"]),
    };
}

function stringAt(address: NativePointer): string | null {
    return address.isNull() ? null : address.readUtf8String();
}

const cipherSuiteNames = new Map([
    [0x000a, "TLS_RSA_WITH_3DES_EDE_CBC_SHA"],
    [0x002f, "TLS_RSA_WITH_AES_128_CBC_SHA"],
    [0x0035, "TLS_RSA_WITH_AES_256_CBC_SHA"],
    [0x003c, "TLS_RSA_WITH_AES_128_CBC_SHA256"],
    [0x003d, "TLS_RSA_WITH_AES_256_CBC_SHA256"],
    [0x009c, "TLS_RSA_WITH_AES_128_GCM_SHA256"],
    [0x009d, "TLS_RSA_WITH_AES_256_GCM_SHA384"],
    [0x1301, "TLS_AES_128_GCM_SHA256"],
    [0x1302, "TLS_AES_256_GCM_SHA384"],
    [0x1303, "TLS_CHACHA20_POLY1305_SHA256"],
    [0xc008, "TLS_ECDHE_ECDSA_WITH_3DES_EDE_CBC_SHA"],
    [0xc009, "TLS_ECDHE_ECDSA_WITH_AES_128_CBC_SHA"],
    [0xc00a, "TLS_ECDHE_ECDSA_WITH_AES_256_CBC_SHA"],
    [0xc012, "TLS_ECDHE_RSA_WITH_3DES_EDE_CBC_SHA"],
    [0xc013, "TLS_ECDHE_RSA_WITH_AES_128_CBC_SHA"],
    [0xc014, "TLS_ECDHE_RSA_WITH_AES_256_CBC_SHA"],
    [0xc023, "TLS_ECDHE_ECDSA_WITH_AES_128_CBC_SHA256"],
    [0xc024, "TLS_ECDHE_ECDSA_WITH_AES_256_CBC_SHA384"],
    [0xc027, "TLS_ECDHE_RSA_WITH_AES_128_CBC_SHA256"],
    [0xc028, "TLS_ECDHE_RSA_WITH_AES_256_CBC_SHA384"],
    [0xc02b, "TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256"],
    [0xc02c, "TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384"],
    [0xc02f, "TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256"],
    [0xc030, "TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384"],
    [0xcca8, "TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256"],
    [0xcca9, "TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256"],
]);

function cipherSuiteName(suite: number): string {
    return cipherSuiteNames.get(suite) ?? `0x${suite.toString(16).padStart(4, "0")}`;
}
