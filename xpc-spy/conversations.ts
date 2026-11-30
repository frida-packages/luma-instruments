import type { MessageEvent } from "./recorder.js";
import { isRecord, summarize } from "./summary.js";
import type { Capture } from "./traffic.js";
import { xpcErrors } from "./xpc.js";

const OPEN_STREAMS = 256;
const FIELDS_PER_MESSAGE = 64;
const FIELD_LENGTH = 200;
const HEADLINE_LENGTH = 120;
const ERROR_DESCRIPTION_KEY = "XPCErrorDescription";

interface Conversation {
    stream: CustomInstrumentStream;
    requests: Map<number, AskedRequest>;
}

interface AskedRequest {
    id: CustomInstrumentStreamMessageId;
    headline: string;
}

export class Conversations {
    readonly #ctx: CustomInstrumentContext;
    readonly #open = new Map<string, Conversation>();

    constructor(ctx: CustomInstrumentContext) {
        this.#ctx = ctx;
    }

    carry(capture: Capture, event: MessageEvent): void {
        const key = `${capture.connection}:${capture.service}`;
        const conversation = this.#conversationFor(key, event);
        const message = messageOf(event, conversation);
        const id = (event.direction === "sent") ? conversation.stream.sentMessage(message) : conversation.stream.receivedMessage(message);
        if (event.kind === "request") {
            conversation.requests.set(event.seq, { id, headline: message.headline });
        }
        if (capture.kind === "error" && capture.object.equals(xpcErrors.connectionInvalid)) {
            this.#close(key);
        }
    }

    skip(capture: Capture): void {
        if (capture.reply !== undefined) {
            this.#open.get(`${capture.connection}:${capture.service}`)?.requests.delete(capture.reply.to);
        }
    }

    #conversationFor(key: string, event: MessageEvent): Conversation {
        const existing = this.#open.get(key);
        if (existing !== undefined) {
            this.#open.delete(key);
            this.#open.set(key, existing);
            return existing;
        }
        if (this.#open.size === OPEN_STREAMS) {
            this.#close(this.#open.keys().next().value!);
        }
        const stream = this.#ctx.openStream({
            label: event.service,
            protocol: { name: "XPC" },
            ...((event.pid !== undefined) ? { details: { pid: event.pid } } : {}),
        });
        const conversation = { stream, requests: new Map() };
        this.#open.set(key, conversation);
        return conversation;
    }

    #close(key: string): void {
        this.#open.get(key)!.stream.close();
        this.#open.delete(key);
    }
}

function messageOf(event: MessageEvent, conversation: Conversation): CustomInstrumentStreamMessage {
    const request = (event.inReplyTo !== undefined) ? conversation.requests.get(event.inReplyTo) : undefined;
    const content = {
        headline: headlineOf(event, request),
        fields: fieldsOf(event.message),
        body: { value: event.message },
        details: detailsOf(event),
    };
    switch (event.kind) {
        case "request":
            return { kind: "request", ...content };
        case "reply":
        case "error":
            if (event.inReplyTo !== undefined) {
                conversation.requests.delete(event.inReplyTo);
                return { kind: "response", replyTo: request?.id, ...content };
            }
            return { kind: (event.kind === "reply") ? "response" : "notification", ...content };
        case "message":
        case "peer":
            return { kind: "notification", ...content };
    }
}

function headlineOf(event: MessageEvent, request: AskedRequest | undefined): string {
    return clipped(event.selector ?? kindHeadline(event) ?? request?.headline ?? mainEntryOf(event.message)
        ?? summarize(event.message, HEADLINE_LENGTH));
}

function kindHeadline({ kind, message, pid }: MessageEvent): string | null {
    switch (kind) {
        case "error":
            return `Error: ${(message as Record<string, string>)[ERROR_DESCRIPTION_KEY]}`;
        case "peer":
            return (pid !== undefined) ? `New peer connection from pid ${pid}` : "New peer connection";
        default:
            return null;
    }
}

function mainEntryOf(message: unknown): string | null {
    if (!isRecord(message)) {
        return null;
    }
    const entry = Object.entries(message).find(([, value]) => ["string", "number", "boolean"].includes(typeof value));
    return (entry !== undefined) ? `${entry[0]}: ${entry[1]}` : null;
}

function fieldsOf(message: unknown): CustomInstrumentStreamMessageField[] {
    if (!isRecord(message)) {
        return [];
    }
    return Object.entries(message)
        .slice(0, FIELDS_PER_MESSAGE)
        .map(([key, value]) => [key, (typeof value === "string") ? clipped(value, FIELD_LENGTH) : summarize(value, FIELD_LENGTH)]);
}

function detailsOf({ seq, kind, pid, latencyMs, backtrace }: MessageEvent): object {
    return {
        seq,
        kind,
        ...((pid !== undefined) ? { pid } : {}),
        ...((latencyMs !== undefined) ? { latencyMs } : {}),
        ...((backtrace !== undefined) ? { backtrace } : {}),
    };
}

function clipped(text: string, length = HEADLINE_LENGTH): string {
    return (text.length > length) ? text.slice(0, length - 1) + "…" : text;
}
