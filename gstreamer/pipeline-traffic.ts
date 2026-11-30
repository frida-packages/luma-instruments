import type { GStreamerApi, StructureText } from "./gstreamer-api.js";

type Sighting = PostedMessage | AskedQuery | AnsweredQuery | PushedEvent;

interface Pipeline {
    address: string;
    name: string;
}

interface PostedMessage {
    kind: "message";
    pipeline: Pipeline;
    type: string;
    source: string;
    structure: StructureText | null;
}

interface AskedQuery {
    kind: "query";
    number: number;
    pipeline: Pipeline;
    type: string;
    pad: string;
    structure: StructureText | null;
}

interface AnsweredQuery {
    kind: "answer";
    number: number;
    answered: boolean;
    structure: StructureText | null;
}

interface PushedEvent {
    kind: "event";
    pipeline: Pipeline;
    type: string;
    pad: string;
    structure: StructureText | null;
}

interface AskedOn {
    stream: CustomInstrumentStream;
    type: string;
    id: CustomInstrumentStreamMessageId;
}

const FLUSH_DELAY_MS = 100;
const FIELDS_PER_MESSAGE = 64;
const FIELD_VALUE_LENGTH = 1024;

export class PipelineTraffic {
    readonly #ctx: CustomInstrumentContext;
    readonly #api: GStreamerApi;
    readonly #listeners: InvocationListener[];
    readonly #streams = new Map<string, CustomInstrumentStream>();
    readonly #asked = new Map<number, AskedOn>();
    #queue: Sighting[] = [];
    #flushTimer: ReturnType<typeof setTimeout> | null = null;
    #lastQuery = 0;

    constructor(ctx: CustomInstrumentContext, api: GStreamerApi) {
        this.#ctx = ctx;
        this.#api = api;
        const traffic = this;
        this.#listeners = [
            Interceptor.attach(api.busPostAddress, {
                onEnter(args) {
                    traffic.#onPost(args[0], args[1]);
                },
            }),
            Interceptor.attach(api.padPeerQueryAddress, {
                onEnter(args) {
                    this.query = args[1];
                    this.number = traffic.#onQuery(args[0], args[1]);
                },
                onLeave(answered) {
                    if (this.number !== null) {
                        traffic.#see({ kind: "answer", number: this.number, answered: answered.toInt32() !== 0,
                            structure: api.queryStructureOf(this.query) });
                    }
                },
            }),
            Interceptor.attach(api.padPushEventAddress, {
                onEnter(args) {
                    traffic.#onEvent(args[0], args[1]);
                },
            }),
        ];
    }

    end(pipeline: string): void {
        this.#streams.get(pipeline)?.close();
        this.#streams.delete(pipeline);
    }

    dispose(): void {
        this.#listeners.forEach(listener => listener.detach());
        Interceptor.flush();
        if (this.#flushTimer !== null) {
            clearTimeout(this.#flushTimer);
            this.#flush();
        }
        this.#streams.forEach(stream => stream.close());
    }

    #onPost(bus: NativePointer, message: NativePointer): void {
        const api = this.#api;
        const source = api.messageSourceOf(message);
        if (source.isNull()) {
            return;
        }
        this.#withPipelineOf(source, (pipeline, root) => {
            if (api.isBusOf(root, bus)) {
                this.#see({
                    kind: "message",
                    pipeline,
                    type: api.messageTypeOf(message),
                    source: api.nameOf(source),
                    structure: api.messageStructureOf(message),
                });
            }
        });
    }

    #onQuery(pad: NativePointer, query: NativePointer): number | null {
        const api = this.#api;
        let number: number | null = null;
        this.#withPipelineOf(pad, pipeline => {
            number = ++this.#lastQuery;
            this.#see({
                kind: "query",
                number,
                pipeline,
                type: api.queryTypeOf(query),
                pad: api.padPathOf(pad),
                structure: api.queryStructureOf(query),
            });
        });
        return number;
    }

    #onEvent(pad: NativePointer, event: NativePointer): void {
        const api = this.#api;
        this.#withPipelineOf(pad, pipeline => {
            this.#see({ kind: "event", pipeline, type: api.eventTypeOf(event), pad: api.padPathOf(pad), structure: api.eventStructureOf(event) });
        });
    }

    #withPipelineOf(object: NativePointer, use: (pipeline: Pipeline, root: NativePointer) => void): void {
        const api = this.#api;
        api.withRootOf(object, root => {
            if (api.isPipeline(root)) {
                use({ address: root.toString(), name: api.nameOf(root) }, root);
            }
        });
    }

    #see(sighting: Sighting): void {
        this.#queue.push(sighting);
        this.#flushTimer ??= setTimeout(() => this.#flush(), FLUSH_DELAY_MS);
    }

    #flush(): void {
        this.#flushTimer = null;
        const sightings = this.#queue;
        this.#queue = [];
        for (const sighting of sightings) {
            this.#carry(sighting);
        }
    }

    #carry(sighting: Sighting): void {
        switch (sighting.kind) {
            case "message":
                this.#streamOf(sighting.pipeline).receivedMessage({
                    kind: "notification",
                    headline: `${sighting.type} from ${sighting.source}`,
                    ...structureContent(sighting.structure),
                });
                break;
            case "query": {
                const stream = this.#streamOf(sighting.pipeline);
                const id = stream.sentMessage({
                    kind: "request",
                    headline: `${sighting.type} query from ${sighting.pad}`,
                    ...structureContent(sighting.structure),
                });
                this.#asked.set(sighting.number, { stream, type: sighting.type, id });
                break;
            }
            case "answer": {
                const asked = this.#asked.get(sighting.number)!;
                this.#asked.delete(sighting.number);
                asked.stream.receivedMessage({
                    kind: "response",
                    replyTo: asked.id,
                    headline: `${asked.type} ${sighting.answered ? "answered" : "not answered"}`,
                    ...structureContent(sighting.structure),
                });
                break;
            }
            case "event":
                this.#streamOf(sighting.pipeline).sentMessage({
                    kind: "notification",
                    headline: `${sighting.type} event on ${sighting.pad}`,
                    ...structureContent(sighting.structure),
                });
                break;
        }
    }

    #streamOf({ address, name }: Pipeline): CustomInstrumentStream {
        let stream = this.#streams.get(address);
        if (stream === undefined) {
            stream = this.#ctx.openStream({ label: name, protocol: { name: "GStreamer" }, details: { address } });
            this.#streams.set(address, stream);
        }
        return stream;
    }
}

function structureContent(structure: StructureText | null): Pick<CustomInstrumentStreamMessageContent, "fields" | "body"> {
    if (structure === null) {
        return {};
    }
    const fields = structure.fields.slice(0, FIELDS_PER_MESSAGE).map(([name, value]): CustomInstrumentStreamMessageField =>
        [name, (value.length > FIELD_VALUE_LENGTH) ? `${value.slice(0, FIELD_VALUE_LENGTH - 1)}…` : value]);
    return { fields, body: { value: structure.text } };
}
