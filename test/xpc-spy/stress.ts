/// <reference path="./luma.d.ts" />

import { instrument } from "../../xpc-spy/main.js";

let carried = 0;
let widgetCalls = 0;

const ctx = {
    openStream() {
        const carry = () => ++carried;
        return { sentMessage: carry, receivedMessage: carry, close() {} };
    },
    widget() {
        return new Proxy({}, { get: () => () => widgetCalls++ });
    },
} as unknown as CustomInstrumentContext;

const config: CustomInstrumentConfig = { settings: { backtraces: false, dataLimit: 4096, messagesPerSecond: 10000 } };
const restored = { services: { rows: [] } } as unknown as CustomInstrumentRestoredState;

const handle = await instrument.create(ctx, config, restored);

const report = setInterval(() => {
    console.log(`carried ${carried}, widget calls ${widgetCalls}`);
}, 2000);

setTimeout(() => {
    clearInterval(report);
    handle.dispose!();
    console.log(`disposed after ${carried} messages`);
}, 12000);
