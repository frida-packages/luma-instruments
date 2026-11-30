import type { Http1StartLine } from "./http1-start-line.js";

export interface StreamSwitch {
    framing: CustomInstrumentPlacement;
    protocol?: CustomInstrumentStreamProtocol;
}

interface Http2FrameRule {
    flags: number;
    stream: "connection" | "stream" | "either";
    fitsLength(length: number): boolean;
}

const http2Preface = "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n";
const http2FrameHeaderSize = 9;
const http2FramesConfirmingBoundary = 2;
const anyLength = () => true;
const http2FrameTypes = {
    data: 0x0,
    headers: 0x1,
    priority: 0x2,
    rstStream: 0x3,
    settings: 0x4,
    pushPromise: 0x5,
    ping: 0x6,
    goAway: 0x7,
    windowUpdate: 0x8,
    continuation: 0x9,
};
const http2FrameRules = new Map<number, Http2FrameRule>([
    [http2FrameTypes.data, { flags: 0x09, stream: "stream", fitsLength: anyLength }],
    [http2FrameTypes.headers, { flags: 0x2d, stream: "stream", fitsLength: anyLength }],
    [http2FrameTypes.priority, { flags: 0x00, stream: "stream", fitsLength: length => length === 5 }],
    [http2FrameTypes.rstStream, { flags: 0x00, stream: "stream", fitsLength: length => length === 4 }],
    [http2FrameTypes.settings, { flags: 0x01, stream: "connection", fitsLength: length => length % 6 === 0 }],
    [http2FrameTypes.pushPromise, { flags: 0x0c, stream: "stream", fitsLength: length => length >= 4 }],
    [http2FrameTypes.ping, { flags: 0x01, stream: "connection", fitsLength: length => length === 8 }],
    [http2FrameTypes.goAway, { flags: 0x00, stream: "connection", fitsLength: length => length >= 8 }],
    [http2FrameTypes.windowUpdate, { flags: 0x00, stream: "either", fitsLength: length => length === 4 }],
    [http2FrameTypes.continuation, { flags: 0x04, stream: "stream", fitsLength: anyLength }],
]);
const headerBlockReadLimit = 8192;
const headerBlockEnd = "\r\n\r\n";
const webSocketUpgradeHeader = /^upgrade:[ \t]*websocket[ \t]*$/im;

export function startsWithHttp2Preface(data: NativePointer, length: number): boolean {
    return length >= http2Preface.length && textAt(data, http2Preface.length) === http2Preface;
}

export function http2Framing(data: NativePointer, length: number): CustomInstrumentPlacement | null {
    const start = http2FramesStart(new Uint8Array(data.readByteArray(length)!));
    return (start !== null) ? { pattern: "http2.pat", type: "Http2Frame", offset: start } : null;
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

function http2FramesStart(bytes: Uint8Array): number | null {
    if (bytes.length >= http2Preface.length && String.fromCharCode(...bytes.subarray(0, http2Preface.length)) === http2Preface) {
        return http2Preface.length;
    }
    for (let offset = 0; offset + http2FrameHeaderSize <= bytes.length; offset++) {
        if (http2FramesRunToEnd(bytes, offset)) {
            return offset;
        }
    }
    return null;
}

function http2FramesRunToEnd(bytes: Uint8Array, start: number): boolean {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let frames = 0;
    let offset = start;
    while (offset + http2FrameHeaderSize <= bytes.length) {
        const length = (view.getUint8(offset) << 16) | view.getUint16(offset + 1);
        if (!isPlausibleHttp2Frame(length, view.getUint8(offset + 3), view.getUint8(offset + 4), view.getUint32(offset + 5))) {
            return false;
        }
        frames++;
        offset += http2FrameHeaderSize + length;
    }
    return offset === bytes.length || frames >= http2FramesConfirmingBoundary;
}

function isPlausibleHttp2Frame(length: number, type: number, flags: number, streamWord: number): boolean {
    const rule = http2FrameRules.get(type);
    if (rule === undefined || (flags & ~rule.flags) !== 0 || (streamWord & 0x80000000) !== 0 || !rule.fitsLength(length)) {
        return false;
    }
    switch (rule.stream) {
        case "connection":
            return streamWord === 0;
        case "stream":
            return streamWord !== 0;
        case "either":
            return true;
    }
}

function textAt(data: NativePointer, length: number): string {
    return String.fromCharCode(...new Uint8Array(data.readByteArray(length)!));
}
