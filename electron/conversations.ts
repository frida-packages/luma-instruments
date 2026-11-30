import type { ContentsLabel } from "./ipc-log.js";
import { revive } from "./revived-values.js";
import type { Drained, IpcOutcome, IpcRecord } from "./runtime-link.js";

const REQUESTS_KEPT = 1000;

export class Conversations {
    readonly #ctx: CustomInstrumentContext;
    readonly #contentsLabel: ContentsLabel;
    readonly #streams = new Map<number | null, CustomInstrumentStream>();
    readonly #requests = new Map<number, { contents: number | null; channel: string; id: CustomInstrumentStreamMessageId }>();

    constructor(ctx: CustomInstrumentContext, contentsLabel: ContentsLabel) {
        this.#ctx = ctx;
        this.#contentsLabel = contentsLabel;
    }

    take({ messages, settled, gone }: Drained): void {
        for (const record of messages) {
            this.#carry(record);
        }
        for (const outcome of settled) {
            this.#settle(outcome);
        }
        for (const { id } of gone) {
            this.#streams.get(id)?.close();
            this.#streams.delete(id);
        }
    }

    #carry(record: IpcRecord): void {
        const stream = this.#streamOf(record.contents);
        const message = messageOf(record);
        const id = (record.direction === "in") ? stream.receivedMessage(message) : stream.sentMessage(message);
        if (message.kind === "request") {
            this.#requests.set(record.seq, { contents: record.contents, channel: record.channel, id });
            if (this.#requests.size > REQUESTS_KEPT) {
                this.#requests.delete(this.#requests.keys().next().value!);
            }
        }
    }

    #settle(outcome: IpcOutcome): void {
        const request = this.#requests.get(outcome.seq);
        if (request === undefined) {
            return;
        }
        this.#requests.delete(outcome.seq);
        this.#streamOf(request.contents).sentMessage(replyOf(outcome, request.channel, request.id));
    }

    #streamOf(contents: number | null): CustomInstrumentStream {
        let stream = this.#streams.get(contents);
        if (stream === undefined) {
            stream = this.#ctx.openStream({
                label: this.#contentsLabel(contents),
                protocol: { name: "Electron IPC" },
                ...((contents !== null) ? { details: { webContents: contents } } : {}),
            });
            this.#streams.set(contents, stream);
        }
        return stream;
    }
}

function messageOf(record: IpcRecord): CustomInstrumentStreamMessage {
    const args = revive(record.args);
    const content = {
        headline: record.channel,
        fields: argumentFields(args),
        body: { value: args },
        details: {
            seq: record.seq,
            kind: record.kind,
            ...((record.frame !== null) ? { frame: record.frame.join("/") } : {}),
            ...((record.ports !== 0) ? { ports: record.ports } : {}),
        },
    };
    return record.pending ? { kind: "request", ...content } : { kind: "notification", ...content };
}

function replyOf(outcome: IpcOutcome, channel: string, replyTo: CustomInstrumentStreamMessageId): CustomInstrumentStreamMessage {
    const [outcomeName, value] = outcome.ok ? ["result", revive(outcome.value)] : ["error", outcome.error];
    return {
        kind: "response",
        replyTo,
        headline: `${channel} → ${outcomeName}`,
        fields: [["Duration", `${outcome.duration} ms`]],
        body: { value },
        details: { seq: outcome.seq },
    };
}

function argumentFields(args: unknown[]): CustomInstrumentStreamMessageField[] {
    const fields: CustomInstrumentStreamMessageField[] = [["Arguments", String(args.length)]];
    if (args.length !== 0) {
        fields.push(["Types", args.map(typeOf).join(", ")]);
    }
    return fields;
}

function typeOf(value: unknown): string {
    if (value === null) {
        return "null";
    }
    if (Array.isArray(value)) {
        return "array";
    }
    if (typeof value === "object") {
        const { name } = value.constructor;
        return (name === "Object") ? "object" : name;
    }
    return typeof value;
}
