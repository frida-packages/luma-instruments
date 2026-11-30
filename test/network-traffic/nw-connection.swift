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
case "quic-messages":
    exchangeMessagesOverQuic()
case "rare-calls":
    exchangeThroughRareCalls()
default:
    fatalError("the mode is tls, tcp, quic, quic-messages or rare-calls")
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

func exchangeMessagesOverQuic() {
    let group = NWConnectionGroup(with: NWMultiplexGroup(to: .hostPort(host: "127.0.0.1", port: port)),
                                  using: NWParameters(quic: trustingQUIC(.bidirectional)))
    let ready = DispatchSemaphore(value: 0)
    group.stateUpdateHandler = { state in
        print("group state \(state)")
        if case .ready = state {
            ready.signal()
        }
    }
    group.setReceiveHandler { message, content, isComplete in
        print("message received \(content?.count ?? 0) bytes, complete \(isComplete)")
    }
    group.start(queue: queue)
    ready.wait()
    group.send(content: http3Request("/first")) { error in print("/first sent \(String(describing: error))") }
    waitForEnter()
    group.send(content: http3Request("/second")) { error in print("/second sent \(String(describing: error))") }
    sleep(2)
    group.cancel()
    sleep(1)
}

func exchangeThroughRareCalls() {
    let parameters = nw_parameters_create_secure_tcp({ tls in
        trustAnyCertificate(nw_tls_copy_sec_protocol_options(tls))
    }, _nw_parameters_configure_protocol_default_configuration)
    let connection = nw_connection_create(nw_endpoint_create_host("127.0.0.1", "\(port)"), parameters)
    let ready = DispatchSemaphore(value: 0)
    nw_connection_set_state_changed_handler(connection) { state, _ in
        print("state \(state)")
        if state == nw_connection_state_ready {
            ready.signal()
        }
    }
    nw_connection_set_queue(connection, queue)
    nw_connection_start(connection)
    ready.wait()
    receiveMultiple(on: connection)
    nw_connection_send_idempotent(connection, http1Request("/first").withUnsafeBytes { DispatchData(bytes: $0) } as __DispatchData,
                                  _nw_content_context_default_message, true)
    waitForEnter()
    nw_connection_batch(connection) {
        nw_connection_send(connection, http1Request("/second").withUnsafeBytes { DispatchData(bytes: $0) } as __DispatchData,
                           _nw_content_context_default_message, true) { _ in print("/second sent") }
    }
    sleep(1)
    nw_connection_cancel(connection)
    sleep(1)
}

func receiveMultiple(on connection: nw_connection_t) {
    nw_connection_receive_multiple(connection, 1, 65536) { content, _, isComplete, error in
        print("received \(content.map { ($0 as DispatchData).count } ?? 0) bytes, complete \(isComplete)")
        if isComplete && error == nil {
            receiveMultiple(on: connection)
        }
    }
}

@_silgen_name("nw_connection_send_idempotent")
func nw_connection_send_idempotent(_ connection: nw_connection_t, _ content: __DispatchData?, _ context: nw_content_context_t,
                                   _ isComplete: Bool)

@_silgen_name("nw_connection_receive_multiple")
func nw_connection_receive_multiple(_ connection: nw_connection_t, _ minimumIncompleteLength: UInt32, _ maximumLength: UInt32,
                                    _ completion: @escaping @convention(block) (__DispatchData?, nw_content_context_t?, Bool,
                                                                                nw_error_t?) -> Void)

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
