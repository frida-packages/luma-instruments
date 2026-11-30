import type { ChannelMessage, Reply, TrackedChannel, TrafficObserver } from "./channel-log.js";
import type { Decoded, Decoding } from "./message-decoding.js";
import { channelLabel } from "./message-cells.js";
import type { Settings } from "./settings.js";

type Side = "dart" | "host";

const REQUESTS_KEPT = 2000;

export class Conversations implements TrafficObserver {
    readonly #ctx: CustomInstrumentContext;
    readonly #settings: Settings;
    readonly #streams = new Map<TrackedChannel, CustomInstrumentStream>();
    readonly #requests = new Map<number, CustomInstrumentStreamMessageId>();

    constructor(ctx: CustomInstrumentContext, settings: Settings) {
        this.#ctx = ctx;
        this.#settings = settings;
    }

    onChannelChanged(): void {
    }

    onMessage(message: ChannelMessage): void {
        if (!this.#settings.showConversations) {
            return;
        }
        const id = this.#carry(message.channel, senderOf(message), messageOf(message));
        if (message.expectsReply) {
            this.#requests.set(message.id, id);
            if (this.#requests.size > REQUESTS_KEPT) {
                this.#requests.delete(this.#requests.keys().next().value!);
            }
        }
    }

    onReply(message: ChannelMessage): void {
        const replyTo = this.#requests.get(message.id);
        this.#requests.delete(message.id);
        if (!this.#settings.showConversations) {
            return;
        }
        const replier: Side = (senderOf(message) === "dart") ? "host" : "dart";
        this.#carry(message.channel, replier, replyOf(message, message.reply!, replyTo));
    }

    #carry(channel: TrackedChannel, sender: Side, carried: CustomInstrumentStreamMessage): CustomInstrumentStreamMessageId {
        const stream = this.#streamOf(channel);
        return (sender === "dart") ? stream.sentMessage(carried) : stream.receivedMessage(carried);
    }

    #streamOf(channel: TrackedChannel): CustomInstrumentStream {
        let stream = this.#streams.get(channel);
        if (stream === undefined) {
            stream = this.#ctx.openStream({ label: channelLabel(channel), protocol: { name: "Flutter" }, details: { engine: channel.engine } });
            this.#streams.set(channel, stream);
        }
        return stream;
    }
}

function senderOf(message: ChannelMessage): Side {
    return (message.direction === "to-host") ? "dart" : "host";
}

function messageOf(message: ChannelMessage): CustomInstrumentStreamMessage {
    const { decoded } = message.request;
    const content = {
        fields: fieldsOf(message.request),
        ...bodyOf(decoded),
        details: { number: message.id, size: message.size, bytes: message.bytes.buffer },
    };
    switch (decoded.form) {
        case "call":
            return { kind: "request", headline: decoded.method, ...content };
        case "success":
            return { kind: "notification", headline: "Event", ...content };
        case "error":
            return { kind: "notification", headline: `Event error ${decoded.code}`, ...content };
        case "value":
        case "empty":
            return { kind: message.expectsReply ? "request" : "notification", headline: "Message", ...content };
    }
}

function replyOf(message: ChannelMessage, reply: Reply, replyTo: CustomInstrumentStreamMessageId | undefined): CustomInstrumentStreamMessage {
    const request = message.request.decoded;
    const method = (request.form === "call") ? `${request.method} → ` : "";
    return {
        kind: "response",
        replyTo,
        headline: method + outcomeOf(reply.decoding.decoded, request),
        fields: [...fieldsOf(reply.decoding), ["Latency", `${reply.latencyMs} ms`]],
        ...bodyOf(reply.decoding.decoded),
        details: { number: message.id, size: reply.size, bytes: reply.bytes.buffer },
    };
}

function outcomeOf(reply: Decoded, request: Decoded): string {
    switch (reply.form) {
        case "success":
            return "success";
        case "error":
            return `error ${reply.code}`;
        case "empty":
            return (request.form === "call") ? "not implemented" : "empty";
        case "call":
        case "value":
            return "reply";
    }
}

function fieldsOf({ decoded, truncated }: Decoding): CustomInstrumentStreamMessageField[] {
    if (decoded.form === "empty") {
        return [];
    }
    const fields: CustomInstrumentStreamMessageField[] = [["Codec", decoded.codec]];
    if (decoded.partial) {
        fields.push(["Decoded", "up to a type the codec does not know"]);
    }
    if (truncated) {
        fields.push(["Kept", "the start only"]);
    }
    return fields;
}

function bodyOf(decoded: Decoded): { body?: CustomInstrumentStreamMessageBody } {
    switch (decoded.form) {
        case "call":
            return { body: { value: decoded.args } };
        case "success":
            return { body: { value: decoded.result } };
        case "error":
            return { body: { value: { code: decoded.code, message: decoded.message, details: decoded.details } } };
        case "value":
            return { body: { value: decoded.value } };
        case "empty":
            return {};
    }
}
