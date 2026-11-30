import type { Drained, TrafficRecord, TrafficUpdate } from "./runtime-kit.js";
import { type Runtime, runtimeLabel } from "./runtimes.js";
import type { Settings } from "./settings.js";
import { parsed } from "./traffic-view.js";

interface Call {
    stream: CustomInstrumentStream;
    record: TrafficRecord;
    id: CustomInstrumentStreamMessageId;
}

const CALLS_AWAITING = 2000;

export class Conversations {
    readonly #ctx: CustomInstrumentContext;
    readonly #settings: Settings;
    readonly #streams = new Map<Runtime, CustomInstrumentStream>();
    readonly #awaiting = new Map<string, Call>();

    constructor(ctx: CustomInstrumentContext, settings: Settings) {
        this.#ctx = ctx;
        this.#settings = settings;
    }

    add(runtime: Runtime, { records, updates }: Drained): void {
        for (const record of records) {
            if (this.#settings.shows(record.module, record.method)) {
                this.#carry(runtime, record);
            }
        }
        for (const update of updates) {
            this.#settle(runtime, update);
        }
    }

    close(runtime: Runtime): void {
        this.#streams.get(runtime)?.close();
        this.#streams.delete(runtime);
    }

    #carry(runtime: Runtime, record: TrafficRecord): void {
        const stream = this.#streamOf(runtime);
        const content = {
            headline: `${record.module}.${record.method}`,
            body: { value: parsed(record.args) },
            details: { seq: record.seq },
        };
        if (record.direction !== "to native") {
            stream.receivedMessage({ kind: "notification", ...content });
            return;
        }
        const id = stream.sentMessage({ kind: "request", ...content });
        this.#awaiting.set(`${runtime.number}:${record.seq}`, { stream, record, id });
        if (this.#awaiting.size > CALLS_AWAITING) {
            this.#awaiting.delete(this.#awaiting.keys().next().value!);
        }
    }

    #settle(runtime: Runtime, update: TrafficUpdate): void {
        const key = `${runtime.number}:${update.seq}`;
        const call = this.#awaiting.get(key);
        if (call === undefined) {
            return;
        }
        this.#awaiting.delete(key);
        call.stream.receivedMessage({
            kind: "response",
            replyTo: call.id,
            headline: `${call.record.module}.${call.record.method} ${update.status}`,
            fields: [["Duration", `${update.ms} ms`]],
            body: { value: parsed(update.result) },
            details: { seq: update.seq },
        });
    }

    #streamOf(runtime: Runtime): CustomInstrumentStream {
        let stream = this.#streams.get(runtime);
        if (stream === undefined) {
            stream = this.#ctx.openStream({ label: `${Process.mainModule.name} · ${runtimeLabel(runtime)}`, protocol: { name: "React Native" } });
            this.#streams.set(runtime, stream);
        }
        return stream;
    }
}
