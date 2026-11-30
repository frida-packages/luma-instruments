import type { ChannelLog, ChannelMessage, TrackedChannel, TrafficObserver } from "./channel-log.js";
import type { ChannelPages } from "./channel-pages.js";
import type { ChannelTable } from "./channel-table.js";
import type { MessageTable } from "./message-table.js";
import type { StatusLine } from "./status-line.js";

export class TrafficView implements TrafficObserver {
    readonly #log: ChannelLog;
    readonly #messages: MessageTable;
    readonly #channels: ChannelTable;
    readonly #pages: ChannelPages;
    readonly #status: StatusLine;

    constructor(log: ChannelLog, views: { messages: MessageTable; channels: ChannelTable; pages: ChannelPages; status: StatusLine }) {
        this.#log = log;
        this.#messages = views.messages;
        this.#channels = views.channels;
        this.#pages = views.pages;
        this.#status = views.status;
    }

    onChannelChanged(channel: TrackedChannel): void {
        this.#channels.show(channel);
        this.#pages.onChannelChanged(channel);
        this.#status.showTotals(this.#log.totals);
    }

    onMessage(message: ChannelMessage): void {
        this.#messages.show(message);
        this.#pages.onMessage(message);
    }

    onReply(message: ChannelMessage): void {
        this.#messages.update(message);
        this.#pages.onReply(message);
    }
}

