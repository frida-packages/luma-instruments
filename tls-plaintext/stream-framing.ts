import type { Http1StartLine } from "./http1-start-line.js";

export interface StreamSwitch {
    framing: CustomInstrumentPlacement;
    protocol?: CustomInstrumentStreamProtocol;
}

const http2Preface = "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n";
const headerBlockReadLimit = 8192;
const headerBlockEnd = "\r\n\r\n";
const webSocketUpgradeHeader = /^upgrade:[ \t]*websocket[ \t]*$/im;

export function http2Framing(data: NativePointer, length: number): CustomInstrumentPlacement {
    const start = (length >= http2Preface.length && textAt(data, http2Preface.length) === http2Preface) ? http2Preface.length : 0;
    return { pattern: "http2.pat", type: "Http2Frame", offset: start };
}

export function webSocketFraming(offset: number): CustomInstrumentPlacement {
    return { pattern: "websocket.pat", type: "WebSocketFrame", offset };
}

export function webSocketFramesStart(startLine: Http1StartLine | null, data: NativePointer, length: number): number | null {
    if (startLine?.kind !== "response" || startLine.status !== 101) {
        return null;
    }
    const headerBlock = textAt(data, Math.min(length, headerBlockReadLimit));
    const end = headerBlock.indexOf(headerBlockEnd);
    if (end === -1 || !webSocketUpgradeHeader.test(headerBlock.slice(0, end))) {
        return null;
    }
    return end + headerBlockEnd.length;
}

function textAt(data: NativePointer, length: number): string {
    return String.fromCharCode(...new Uint8Array(data.readByteArray(length)!));
}
