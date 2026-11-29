import std.core;
import std.mem;

#pragma endian big

struct Http2Frames {
    Http2Frame frames[while(!std::mem::eof())];
};

struct Http2Frame {
    u24 length;
    Http2FrameType type;
    match (type) {
        (Http2FrameType::Data): Http2DataFlags flags;
        (Http2FrameType::Headers): Http2HeadersFlags flags;
        (Http2FrameType::Settings | Http2FrameType::Ping): Http2AckFlags flags;
        (Http2FrameType::PushPromise): Http2PushPromiseFlags flags;
        (Http2FrameType::Continuation): Http2ContinuationFlags flags;
        (_): u8 flags;
    }
    Http2StreamIdentifier stream;
    match (type) {
        (Http2FrameType::Data): Http2Data payload;
        (Http2FrameType::Headers): Http2Headers payload;
        (Http2FrameType::Priority): Http2Priority payload;
        (Http2FrameType::RstStream): Http2RstStream payload;
        (Http2FrameType::Settings): Http2Setting settings[length / 6];
        (Http2FrameType::PushPromise): Http2PushPromise payload;
        (Http2FrameType::Ping): u8 opaqueData[length];
        (Http2FrameType::GoAway): Http2GoAway payload;
        (Http2FrameType::WindowUpdate): Http2WindowUpdate payload;
        (Http2FrameType::Continuation): u8 headerBlockFragment[length];
        (_): u8 payload[length];
    }
};

enum Http2FrameType : u8 {
    Data = 0x0,
    Headers = 0x1,
    Priority = 0x2,
    RstStream = 0x3,
    Settings = 0x4,
    PushPromise = 0x5,
    Ping = 0x6,
    GoAway = 0x7,
    WindowUpdate = 0x8,
    Continuation = 0x9,
};

enum Http2Flag : u8 {
    Padded = 0x08,
    Priority = 0x20,
};

bitfield Http2DataFlags {
    padding : 4;
    padded : 1;
    padding : 2;
    endStream : 1;
} [[bitfield_order(std::core::BitfieldOrder::MostToLeastSignificant, 8)]];

bitfield Http2HeadersFlags {
    padding : 2;
    priority : 1;
    padding : 1;
    padded : 1;
    endHeaders : 1;
    padding : 1;
    endStream : 1;
} [[bitfield_order(std::core::BitfieldOrder::MostToLeastSignificant, 8)]];

bitfield Http2AckFlags {
    padding : 7;
    ack : 1;
} [[bitfield_order(std::core::BitfieldOrder::MostToLeastSignificant, 8)]];

bitfield Http2PushPromiseFlags {
    padding : 4;
    padded : 1;
    endHeaders : 1;
    padding : 2;
} [[bitfield_order(std::core::BitfieldOrder::MostToLeastSignificant, 8)]];

bitfield Http2ContinuationFlags {
    padding : 5;
    endHeaders : 1;
    padding : 2;
} [[bitfield_order(std::core::BitfieldOrder::MostToLeastSignificant, 8)]];

bitfield Http2StreamIdentifier {
    reserved : 1;
    id : 31;
} [[bitfield_order(std::core::BitfieldOrder::MostToLeastSignificant, 32)]];

struct Http2Data {
    if (parent.flags & Http2Flag::Padded) {
        u8 padLength;
        u8 data[parent.length - 1 - padLength];
        u8 padding[padLength];
    } else {
        u8 data[parent.length];
    }
};

struct Http2Headers {
    u32 fixedSize = 0;
    if (parent.flags & Http2Flag::Padded) {
        u8 padLength;
        fixedSize = 1 + padLength;
    }
    if (parent.flags & Http2Flag::Priority) {
        Http2Priority priority;
        fixedSize += 5;
    }
    u8 headerBlockFragment[parent.length - fixedSize];
    if (parent.flags & Http2Flag::Padded) {
        u8 padding[padLength];
    }
};

struct Http2Priority {
    Http2StreamDependency dependency;
    u8 weight;
};

bitfield Http2StreamDependency {
    exclusive : 1;
    streamDependency : 31;
} [[bitfield_order(std::core::BitfieldOrder::MostToLeastSignificant, 32)]];

struct Http2RstStream {
    Http2ErrorCode errorCode;
};

enum Http2ErrorCode : u32 {
    NoError = 0x0,
    ProtocolError = 0x1,
    InternalError = 0x2,
    FlowControlError = 0x3,
    SettingsTimeout = 0x4,
    StreamClosed = 0x5,
    FrameSizeError = 0x6,
    RefusedStream = 0x7,
    Cancel = 0x8,
    CompressionError = 0x9,
    ConnectError = 0xa,
    EnhanceYourCalm = 0xb,
    InadequateSecurity = 0xc,
    Http11Required = 0xd,
};

struct Http2Setting {
    Http2SettingIdentifier identifier;
    u32 value;
};

enum Http2SettingIdentifier : u16 {
    HeaderTableSize = 0x1,
    EnablePush = 0x2,
    MaxConcurrentStreams = 0x3,
    InitialWindowSize = 0x4,
    MaxFrameSize = 0x5,
    MaxHeaderListSize = 0x6,
    EnableConnectProtocol = 0x8,
    NoRfc7540Priorities = 0x9,
};

struct Http2PushPromise {
    u32 fixedSize = 4;
    if (parent.flags & Http2Flag::Padded) {
        u8 padLength;
        fixedSize += 1 + padLength;
    }
    Http2StreamIdentifier promisedStream;
    u8 headerBlockFragment[parent.length - fixedSize];
    if (parent.flags & Http2Flag::Padded) {
        u8 padding[padLength];
    }
};

struct Http2GoAway {
    Http2StreamIdentifier lastStream;
    Http2ErrorCode errorCode;
    u8 additionalDebugData[parent.length - 8];
};

struct Http2WindowUpdate {
    Http2WindowSizeIncrement increment;
};

bitfield Http2WindowSizeIncrement {
    reserved : 1;
    windowSizeIncrement : 31;
} [[bitfield_order(std::core::BitfieldOrder::MostToLeastSignificant, 32)]];
