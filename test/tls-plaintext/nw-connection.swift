import Foundation
import Network

setvbuf(stdout, nil, _IOLBF, 0)

let arguments = CommandLine.arguments
let mode = arguments[1]
let port = NWEndpoint.Port(rawValue: UInt16(arguments[2])!)!
let queue = DispatchQueue(label: "nw-connection")

print("pid \(ProcessInfo.processInfo.processIdentifier), \(mode) to 127.0.0.1:\(port)")
switch mode {
case "tls":
    exchange(using: NWParameters(tls: trustingTLS(alpn: ["http/1.1"])))
case "tcp":
    exchange(using: .tcp)
case "quic":
    exchangeOverQuic()
default:
    fatalError("the mode is tls, tcp or quic")
}

func exchange(using parameters: NWParameters) {
    let connection = NWConnection(host: "127.0.0.1", port: port, using: parameters)
    let ready = DispatchSemaphore(value: 0)
    connection.stateUpdateHandler = { state in
        print("state \(state)")
        if case .ready = state {
            ready.signal()
        }
    }
    connection.start(queue: queue)
    ready.wait()
    receive(on: connection, "connection")
    connection.send(content: http1Request("/first"), completion: .contentProcessed { _ in print("/first sent") })
    waitForEnter()
    connection.send(content: http1Request("/second"), completion: .contentProcessed { _ in print("/second sent") })
    sleep(1)
    connection.cancel()
    sleep(1)
}

func exchangeOverQuic() {
    let group = NWConnectionGroup(with: NWMultiplexGroup(to: .hostPort(host: "127.0.0.1", port: port)),
                                  using: NWParameters(quic: trustingQUIC(.bidirectional)))
    let ready = DispatchSemaphore(value: 0)
    group.stateUpdateHandler = { state in
        print("group state \(state)")
        if case .ready = state {
            ready.signal()
        }
    }
    group.newConnectionHandler = { stream in
        stream.start(queue: queue)
        receive(on: stream, "incoming stream")
    }
    group.start(queue: queue)
    ready.wait()
    let control = NWConnection(from: group, using: trustingQUIC(.unidirectional))!
    control.start(queue: queue)
    control.send(content: Data([0x00, 0x04, 0x00]), isComplete: false, completion: .contentProcessed { _ in print("control sent") })
    request("/first", over: group)
    request("/second", over: group)
    waitForEnter()
    request("/third", over: group)
    sleep(2)
    group.cancel()
    sleep(1)
}

func request(_ path: String, over group: NWConnectionGroup) {
    let stream = NWConnection(from: group)!
    stream.start(queue: queue)
    receive(on: stream, path)
    stream.send(content: http3Request(path), contentContext: .defaultMessage, isComplete: true,
                completion: .contentProcessed { _ in print("\(path) sent") })
}

func waitForEnter() {
    sleep(2)
    print("waiting; press enter")
    _ = readLine()
}

func receive(on connection: NWConnection, _ tag: String) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, isComplete, error in
        if let data {
            print("\(tag) received \(data.count) bytes")
        }
        if isComplete || error != nil {
            print("\(tag) ended")
            return
        }
        receive(on: connection, tag)
    }
}

func trustingTLS(alpn: [String]) -> NWProtocolTLS.Options {
    let options = NWProtocolTLS.Options()
    for name in alpn {
        sec_protocol_options_add_tls_application_protocol(options.securityProtocolOptions, name)
    }
    trustAnyCertificate(options.securityProtocolOptions)
    return options
}

func trustingQUIC(_ direction: NWProtocolQUIC.Options.Direction) -> NWProtocolQUIC.Options {
    let options = NWProtocolQUIC.Options(alpn: ["h3"])
    options.direction = direction
    trustAnyCertificate(options.securityProtocolOptions)
    return options
}

func trustAnyCertificate(_ options: sec_protocol_options_t) {
    sec_protocol_options_set_verify_block(options, { _, _, complete in complete(true) }, queue)
}

func http1Request(_ path: String) -> Data {
    Data("GET \(path) HTTP/1.1\r\nHost: localhost\r\nUser-Agent: nw-connection\r\n\r\n".utf8)
}

func http3Request(_ path: String) -> Data {
    var fields: [UInt8] = [0x00, 0x00, 0xd1, 0xd7]
    fields += [0x50, UInt8("localhost".utf8.count)] + Array("localhost".utf8)
    fields += [0x51, UInt8(path.utf8.count)] + Array(path.utf8)
    return Data([0x01, UInt8(fields.count)] + fields)
}
