import type { Connection } from "./connections.js";
import { describeEntry, resultText, SUCCESS } from "./iokit.js";
import { type KeptBytes, lengthOf } from "./kept-bytes.js";
import type { CallObservation, CloseObservation, MapObservation, OpenObservation, Payload } from "./tap.js";

export type ConnectionObservation = CallObservation | OpenObservation | CloseObservation | MapObservation;

export class Conversations {
    readonly #ctx: CustomInstrumentContext;
    readonly #open = new Map<number, CustomInstrumentStream>();

    constructor(ctx: CustomInstrumentContext) {
        this.#ctx = ctx;
    }

    carry(observation: ConnectionObservation, details: object): void {
        switch (observation.kind) {
            case "call":
                this.#carryCall(observation, details);
                break;
            case "open":
                this.#streamOf(observation.connection!).sentMessage(openMessage(observation, details));
                break;
            case "close":
                this.#streamOf(observation.connection).sentMessage({ kind: "notification", headline: "Closed", details });
                this.#close(observation.connection);
                break;
            case "map":
                this.#streamOf(observation.connection).sentMessage(mapMessage(observation, details));
                break;
        }
    }

    #carryCall(call: CallObservation, details: object): void {
        const { input, output } = call.detail!;
        const stream = this.#streamOf(call.connection);
        const method = `${call.async ? "Async selector" : "Selector"} ${call.selector}`;
        const request = stream.sentMessage({
            kind: "request",
            headline: method,
            fields: payloadFields(input),
            body: structBody(input.struct),
            details,
        });
        const succeeded = call.result === SUCCESS;
        stream.receivedMessage({
            kind: "response",
            replyTo: request,
            headline: `${method} → ${resultText(call.result)}`,
            fields: [...(succeeded ? payloadFields(output) : []), ["Duration", `${(call.durationNs / 1000).toFixed(1)} µs`]],
            ...(succeeded ? { body: structBody(output.struct) } : {}),
        });
    }

    #streamOf(connection: Connection): CustomInstrumentStream {
        let stream = this.#open.get(connection.port);
        if (stream === undefined) {
            stream = this.#ctx.openStream({
                label: connection.userClient,
                protocol: { name: "IOKit" },
                details: {
                    port: connection.port,
                    ...((connection.service !== null) ? { service: describeEntry(connection.service) } : {}),
                    origin: connection.origin,
                },
            });
            this.#open.set(connection.port, stream);
        }
        return stream;
    }

    #close(connection: Connection): void {
        this.#open.get(connection.port)!.close();
        this.#open.delete(connection.port);
    }
}

function openMessage({ service, type, result }: OpenObservation, details: object): CustomInstrumentStreamMessage {
    return {
        kind: "notification",
        headline: `Opened ${describeEntry(service)}`,
        fields: [["Type", String(type)], ["Result", resultText(result)]],
        details,
    };
}

function mapMessage({ memoryType, result, address, size }: MapObservation, details: object): CustomInstrumentStreamMessage {
    const outcome: CustomInstrumentStreamMessageField[] = (result === SUCCESS)
        ? [["Address", address.toString()], ["Size", String(size)]]
        : [["Result", resultText(result)]];
    return { kind: "notification", headline: `Mapped memory type ${memoryType}`, fields: outcome, details };
}

function payloadFields({ scalars, struct }: Payload): CustomInstrumentStreamMessageField[] {
    const fields: CustomInstrumentStreamMessageField[] = scalars.map((scalar, index) => [`Scalar ${index}`, `0x${scalar.toString(16)}`]);
    if (!(struct instanceof ArrayBuffer)) {
        fields.push(["Struct", `${lengthOf(struct)} bytes, ${struct.bytes.byteLength} kept`]);
    }
    return fields;
}

function structBody(struct: KeptBytes): CustomInstrumentStreamMessageBody | undefined {
    const bytes = (struct instanceof ArrayBuffer) ? struct : struct.bytes;
    return (bytes.byteLength !== 0) ? { bytes } : undefined;
}
