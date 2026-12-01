import Foundation
import XCTest
@testable import MediFlowAppleShared

final class FaultBridge: @unchecked Sendable {
    private let base: URL
    private let lock = NSLock()
    private let client: URLSession
    private var statuses: [Int] = []
    private var intercepted = 0

    @MainActor
    init(_ harness: LockReadHarness, test: XCTestCase, paths: [String], dropBefore: (attempt: Int, path: String)? = nil, dropAfter: Int? = nil, dropAfterPath: String? = nil) throws {
        let port = try XCTUnwrap(ProcessInfo.processInfo.environment["MF_BRIDGE_PORT"])
        base = try XCTUnwrap(URL(string: "http://127.0.0.1:" + port))
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 5
        client = URLSession(configuration: config)
        test.addTeardownBlock { [client] in client.invalidateAndCancel() }
        harness.transport.intercept = { [self] request in
            guard paths.contains(request.route) else { return false }
            do {
                let body = try requestBody(request.request)
                let post = request.request.httpMethod == "POST"
                let attempt = lock.withLock {
                    if post { intercepted += 1 }
                    return intercepted
                }
                if post, let dropBefore, attempt == dropBefore.attempt, request.route == dropBefore.path {
                    print("FaultBridge POST \(request.route) #\(attempt): dropped before Web")
                    request.client?.urlProtocol(request, didFailWithError: URLError(.networkConnectionLost))
                    return true
                }
                let query = request.request.url?.query.map { "?" + $0 } ?? ""
                var web = URLRequest(url: base.appending(path: request.route))
                if !query.isEmpty {
                    web.url = URL(string: web.url!.absoluteString + query)
                }
                web.httpMethod = request.request.httpMethod
                web.httpBody = body
                Task {
                    do {
                        let (data, response) = try await client.data(for: web)
                        let status = (response as! HTTPURLResponse).statusCode
                        if post { lock.withLock { statuses.append(status) } }
                        if post && attempt == dropAfter && status == 201 && (dropAfterPath == nil || request.route == dropAfterPath) {
                            print("FaultBridge POST \(request.route) #\(attempt): dropped committed HTTP 201")
                            request.client?.urlProtocol(request, didFailWithError: URLError(.networkConnectionLost))
                        } else {
                            request.respond(data: data, status: status)
                        }
                    } catch { request.client?.urlProtocol(request, didFailWithError: error) }
                }
            } catch { request.client?.urlProtocol(request, didFailWithError: error) }
            return true
        }
    }

    var webPosts: [Int] { lock.withLock { statuses } }
    var attemptedPosts: Int { lock.withLock { intercepted } }

    func read<T: Decodable>(_ path: String, as type: T.Type) async throws -> T {
        let url = try XCTUnwrap(URL(string: base.absoluteString + path))
        let (data, response) = try await client.data(from: url)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return try JSONDecoder().decode(type, from: data)
    }

    private func requestBody(_ request: URLRequest) throws -> Data? {
        if let data = request.httpBody { return data }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var body = Data()
        var bytes = [UInt8](repeating: 0, count: 4096)
        while true {
            let count = stream.read(&bytes, maxLength: bytes.count)
            guard count >= 0 else { throw stream.streamError ?? URLError(.cannotDecodeRawData) }
            if count == 0 { return body }
            body.append(contentsOf: bytes.prefix(count))
        }
    }
}
