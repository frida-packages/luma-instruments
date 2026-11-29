import std.core;
import std.mem;

#pragma endian big

struct WebSocketFrames {
    WebSocketFrame frames[while(!std::mem::eof())];
};

struct WebSocketFrame {
    WebSocketFrameHeader header;
    u64 length = header.payloadLength;
    match (header.payloadLength) {
        (126): {
            u16 extendedPayloadLength;
            length = extendedPayloadLength;
        }
        (127): {
            u64 extendedPayloadLength;
            length = extendedPayloadLength;
        }
    }
    if (header.masked) {
        u8 maskingKey[4];
        u8 maskedPayload[length];
    } else if (header.opcode == WebSocketOpcode::Text) {
        char text[length];
    } else if (header.opcode == WebSocketOpcode::Close) {
        WebSocketClose close;
    } else {
        u8 payload[length];
    }
};

bitfield WebSocketFrameHeader {
    fin : 1;
    rsv1 : 1;
    rsv2 : 1;
    rsv3 : 1;
    WebSocketOpcode opcode : 4;
    masked : 1;
    payloadLength : 7;
} [[bitfield_order(std::core::BitfieldOrder::MostToLeastSignificant, 16)]];

enum WebSocketOpcode : u8 {
    Continuation = 0x0,
    Text = 0x1,
    Binary = 0x2,
    Close = 0x8,
    Ping = 0x9,
    Pong = 0xa,
};

struct WebSocketClose {
    if (parent.length >= 2) {
        u16 statusCode;
        char reason[parent.length - 2];
    }
};
