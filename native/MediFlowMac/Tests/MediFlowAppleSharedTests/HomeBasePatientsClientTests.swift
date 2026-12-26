// Codex: created 2026-04-18
import Foundation
import CryptoKit
import XCTest
@testable import MediFlowAppleShared

final class HomeBasePatientsClientTests: XCTestCase {
    override func tearDown() {
        MockHomeBaseURLProtocol.requestHandler = nil
        super.tearDown()
    }

    func testScaleCommitCodesRemainTypedAndClear() async throws {
        for failure in [HomeBaseScaleWriteError.patientInactive, .payloadConflict] {
            let client = makeClient { request in
                (HTTPURLResponse(url: request.url!, statusCode: failure == .patientInactive ? 404 : 409, httpVersion: nil, headerFields: nil)!,
                 try JSONSerialization.data(withJSONObject: ["code": failure.rawValue, "error": "Synthetic denial"]))
            }
            do {
                _ = try await client.createEntry(patientId: "p1", payload: .init(id: "scale-1", type: "scale", date: Date(), content: "ENC:synthetic"),
                    credentials: .init(clientId: "test", clientToken: "test"), sessionCookie: "sid=test", ambulatoryId: nil)
                XCTFail("Expected scale denial")
            } catch let actual as HomeBaseScaleWriteError {
                XCTAssertEqual(actual, failure)
                XCTAssertFalse(actual.localizedDescription.isEmpty)
            }
        }
    }

    func testScaleReplayDecodesAlreadyRegisteredReceipt() async throws {
        let client = makeClient { request in
            (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
             Data(#"{"id":"scale-1","version":1,"idempotent":true}"#.utf8))
        }
        let receipt = try await client.createEntry(patientId: "p1", payload: .init(id: "scale-1", type: "scale", date: Date(), content: "ENC:synthetic"),
            credentials: .init(clientId: "test", clientToken: "test"), sessionCookie: "sid=test", ambulatoryId: nil)
        XCTAssertEqual(receipt.id, "scale-1")
        XCTAssertEqual(receipt.idempotent, true)
    }

    func testNativeAuthorityRetirementUsesCurrentSessionAndReferenceOnly() async throws {
        let previous = String(repeating: "a", count: 64), current = String(repeating: "b", count: 64)
        let client = makeClient { request in
            XCTAssertEqual(request.url?.path, "/api/v1/network/ai/authority-retirement")
            XCTAssertEqual(request.httpMethod, "POST"); XCTAssertNil(request.url?.query)
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cache-Control"), "no-store")
            XCTAssertEqual(request.cachePolicy, .reloadIgnoringLocalAndRemoteCacheData)
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "mediflow_session=current-synthetic")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "synthetic-client")
            XCTAssertEqual(try self.requestObject(request) as? [String: String], ["previousAuthorityRef": previous])
            let body: [String: Any] = ["schema": "mediflow.native-authority-retirement.v1", "previousAuthorityRef": previous,
                "currentAuthorityRef": current, "authorityRetired": true, "physicalCleanup": "not_attested"]
            return (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                try JSONSerialization.data(withJSONObject: body))
        }
        let receipt = try await client.verifyPreviousNativeAuthorityRetirement(previous,
            credentials: .init(clientId: "synthetic-client", clientToken: "synthetic-token"), sessionCookie: "mediflow_session=current-synthetic")
        try receipt.validate(previous: previous, current: current)
        XCTAssertThrowsError(try receipt.validate(previous: current, current: previous))
        XCTAssertThrowsError(try receipt.validate(previous: previous, current: previous))
        for (key, forged) in [("authorityRetired", false as Any), ("physicalCleanup", "confirmed"), ("schema", "other")] {
            var body: [String: Any] = ["schema": "mediflow.native-authority-retirement.v1", "previousAuthorityRef": previous,
                "currentAuthorityRef": current, "authorityRetired": true, "physicalCleanup": "not_attested"]
            body[key] = forged
            let invalid = try JSONDecoder().decode(NativeAuthorityRetirement.self, from: JSONSerialization.data(withJSONObject: body))
            XCTAssertThrowsError(try invalid.validate(previous: previous, current: current))
        }
    }

    func testNativeFabricUsesOnlyNamedRoutesAndClosedSelectorOrAttempt() async throws {
        let id = "12345678-1234-4234-8234-123456789abc"
        let grant = String(repeating: "a", count: 64)
        var paths: [String] = []
        let client = makeClient { request in
            let path = try XCTUnwrap(request.url?.path); paths.append("\(request.httpMethod ?? "GET") \(path)")
            XCTAssertNil(request.url?.query)
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cache-Control"), "no-store")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "synthetic-client")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "mediflow_session=synthetic; ambulatory_id=synthetic-ambulatory")
            XCTAssertNil(request.value(forHTTPHeaderField: "x-mediflow-function-model"))
            if path.hasSuffix("/prepare") {
                let body = try self.requestObject(request)
                XCTAssertEqual(Set(body.keys), ["functionId", "patientId", "ambulatoryId", "patientRevision", "input"])
                XCTAssertEqual((body["input"] as? [String: String])?["selector"], "current_patient_insight")
            } else if path.hasSuffix("/generate") || path.hasSuffix("/cancel") {
                XCTAssertEqual(try self.requestObject(request) as? [String: String], ["attemptId": id])
            } else if path.hasSuffix("/project") {
                XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Ordinary-Projection"), grant)
            } else { XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Fabric-Attempt"), id) }
            return (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                Data("{\"schema\":\"mediflow.native-fabric.v1\",\"phase\":\"closed\",\"cleanupConfirmed\":true}".utf8))
        }
        let credentials = HomeBasePairedCredentials(clientId: "synthetic-client", clientToken: "synthetic-token")
        let cookie = "mediflow_session=synthetic"
        _ = try await client.prepareNativeFabric(.init(functionId: .patientInsight, patientId: "synthetic-patient", ambulatoryId: "synthetic-ambulatory", patientRevision: 1, input: .patientInsight), credentials: credentials, sessionCookie: cookie)
        let planData = Data("{\"schemaVersion\":\"mediflow.native-ordinary.source-projection.v1\",\"grantId\":\"\(grant)\",\"functionId\":\"patient_insight\",\"expiresAt\":9999999999999,\"roster\":[{\"entity\":\"patient\",\"id\":\"synthetic-patient\",\"fields\":[\"notes\"]}]}".utf8)
        let plan = try JSONDecoder().decode(NativeOrdinaryProjectionPlan.self, from: planData)
        _ = try await client.projectNativeFabric(plan, body: Data("{}".utf8), credentials: credentials, sessionCookie: cookie, ambulatoryId: "synthetic-ambulatory")
        _ = try await client.commandNativeFabric(.generate(id), credentials: credentials, sessionCookie: cookie, ambulatoryId: "synthetic-ambulatory")
        _ = try await client.statusNativeFabric(attemptId: id, credentials: credentials, sessionCookie: cookie, ambulatoryId: "synthetic-ambulatory")
        _ = try await client.commandNativeFabric(.cancel(id), credentials: credentials, sessionCookie: cookie, ambulatoryId: "synthetic-ambulatory")
        _ = try await client.cancelNativeFabricProjection(plan, credentials: credentials, sessionCookie: cookie, ambulatoryId: "synthetic-ambulatory")
        XCTAssertEqual(paths, ["POST /api/v1/network/ai/fabric/prepare", "POST /api/v1/network/ai/fabric/project", "POST /api/v1/network/ai/fabric/generate", "GET /api/v1/network/ai/fabric/status", "POST /api/v1/network/ai/fabric/cancel", "DELETE /api/v1/network/ai/fabric/project"])
    }
    func testNativeFabricFailureDoesNotExposeHostErrorTextOrUnknownCodes() async throws {
        for code in ["function_disabled", "forged-sensitive-message"] {
            let client = makeClient { request in
                (HTTPURLResponse(url: request.url!, statusCode: 403, httpVersion: nil, headerFields: nil)!,
                 Data("{\"code\":\"\(code)\",\"error\":\"sensitive synthetic host marker\"}".utf8))
            }
            do {
                _ = try await client.statusNativeFabric(attemptId: nil, credentials: .init(clientId: "synthetic", clientToken: "synthetic"), sessionCookie: "mediflow_session=synthetic", ambulatoryId: nil)
                XCTFail("Expected closed typed failure")
            } catch let error as NativeFabricFailure {
                XCTAssertEqual(error.code, code == "function_disabled" ? .functionDisabled : .unavailable)
            }
        }
    }

    func testArchiveHealthErrorsUseOnlyPublicCodeBeforeSendingCredentials() async throws {
        let messages = [
            "DATA_DIR_UNAVAILABLE": "La cartella dell’archivio sul Mac non è disponibile. Verifica l’accesso alla cartella dati sul Mac e riprova.",
            "DB_MISSING": "L’archivio sul Mac non è stato trovato. Verifica la cartella dati o un backup valido sul Mac, conservando l’originale.",
            "DB_SCHEMA_MISSING": "L’archivio richiede una versione compatibile di MediFlow. Verifica il recupero sul Mac, conservando l’originale.",
            "DB_NATIVE_DEPENDENCY_INVALID": "Il componente SQLite sul Mac non è disponibile o compatibile. Verifica l’installazione di MediFlow sul Mac e riavviala.",
            "DB_NATIVE_DEPENDENCY_MISSING": "Il componente SQLite sul Mac non è disponibile o compatibile. Verifica l’installazione di MediFlow sul Mac e riavviala.",
            "DB_QUERY_FAILED": "L’archivio sul Mac non è leggibile. Verifica MediFlow sul Mac, conservando l’originale.",
            "AUTH_CONTROL_UNAVAILABLE": "Il servizio di accesso sul Mac non è disponibile. Verifica MediFlow sul Mac e riprova.",
            "UNKNOWN_FUTURE_CODE": "Il servizio di accesso sul Mac non è disponibile. Verifica MediFlow sul Mac e riprova."
        ]
        for status in [200, 503] {
            for (code, message) in messages {
                var paths: [String] = []
                let client = makeClient { request in
                    paths.append(request.url!.path)
                    let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
                    return (response, try JSONSerialization.data(withJSONObject: [
                        "status": "error", "isSetup": false, "hasSession": false,
                        "error": ["code": code, "category": "unknown", "message": "/private/synthetic/raw-secret",
                                  "nextAction": "unsafe command", "remediationCommand": "unsafe command"],
                        "db": ["state": "unavailable"]]))
                }
                do {
                    _ = try await client.login(username: "doctor", password: "1992", credentials: creds)
                    XCTFail("Health failure must stop login")
                } catch {
                    XCTAssertEqual(error.localizedDescription, message, "\(status) \(code)")
                }
                XCTAssertEqual(paths, ["/api/auth/check"])
            }
        }
    }

    func testCreateAttachmentSendsOnlySealedPairedProjection() async throws {
        let masterKey = SymmetricKey(data: Data(repeating: 5, count: 32))
        let rawData = Data("PDF".utf8).base64EncodedString()
        let payload = try ClinicalFieldCrypto.sealAttachmentCreatePayload(
            name: "referto.pdf",
            path: "uploads/referto.pdf",
            data: rawData,
            type: "application/pdf",
            size: 3,
            masterKey: masterKey
        )
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.url?.path, "/api/v1/network/patients/patient-1/attachments")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Source-Surface"), "native")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
            XCTAssertEqual(
                request.value(forHTTPHeaderField: "Cookie"),
                "mediflow_session=session-123; ambulatory_id=amb-1"
            )

            let object = try self.requestObject(request)
            XCTAssertEqual(Set(object.keys), Set(["name", "path", "data", "type", "size"]))
            for field in ["name", "path", "data"] {
                let value = try XCTUnwrap(object[field] as? String)
                XCTAssertTrue(value.hasPrefix(CryptoService.encPrefix), "field \(field)")
            }
            for field in [
                "id", "patientId", "summarySnapshot", "parseEvidenceArtifactSnapshot",
                "ocrQueueState", "ocrQueueReason", "createdAt", "updatedAt",
            ] {
                XCTAssertFalse(object.keys.contains(field), "field \(field)")
            }
            XCTAssertEqual(object["type"] as? String, "application/pdf")
            XCTAssertEqual(object["size"] as? Int, 3)

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 201,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (response, Data(#"{"id":"attachment-1"}"#.utf8))
        }

        let created = try await client.createAttachment(
            patientId: "patient-1",
            payload: payload,
            credentials: creds,
            sessionCookie: cookie,
            ambulatoryId: "amb-1"
        )

        XCTAssertEqual(created, HomeBaseCreatedResource(id: "attachment-1", version: nil))
    }

    private func collectionPayload() throws -> HomeBaseAttachmentCreatePayload {
        let payload = try ClinicalFieldCrypto.sealAttachmentCreatePayload(
            name: "referto.pdf", path: "uploads/referto.pdf", data: Data("PDF".utf8).base64EncodedString(),
            type: "application/pdf", size: 3, masterKey: SymmetricKey(data: Data(repeating: 5, count: 32)))
        let rows = [HomeBaseAttachmentSummary(id: "attachment-0", patientId: "patient-1", name: "", type: "application/pdf",
            size: 1, path: "", summarySnapshot: nil, parseEvidenceArtifactSnapshot: nil, ocrQueueState: nil, ocrQueueReason: nil,
            ocrQueueUpdatedAt: nil, ocrReplayArtifactSnapshot: nil, createdAt: nil,
            currentness: HomeBaseAttachmentCurrentness(sourceRef: String(repeating: "c", count: 64), revision: 1, freshnessEpoch: 1))]
        return payload.expecting(try HomeBaseAttachmentCollectionPrecondition.expected(from: rows))
    }

    func testCreateAttachmentChangedCollectionIsATypedRefusalWithoutRetry() async throws {
        var calls = 0
        let client = makeClient { request in
            calls += 1
            let object = try self.requestObject(request)
            let collection = try XCTUnwrap(object["expectedCollection"] as? [[String: Any]])
            XCTAssertEqual(collection.first?["id"] as? String, "attachment-0")
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 409, httpVersion: nil,
                                           headerFields: ["Content-Type": "application/json"])!
            return (response, Data(#"{"error":"Attachment collection changed. Review the documents again."}"#.utf8))
        }
        do {
            _ = try await client.createAttachment(patientId: "patient-1", payload: try collectionPayload(),
                                                  credentials: creds, sessionCookie: cookie, ambulatoryId: "amb-1")
            XCTFail("A changed collection must not be reported as created")
        } catch {
            XCTAssertEqual(error as? HomeBaseClientError, .attachmentCollectionChanged)
        }
        XCTAssertEqual(calls, 1)
    }

    func testCreateAttachmentFallsBackOnlyForAHomeBaseThatRejectsTheFieldByPresence() async throws {
        var bodies: [[String: Any]] = []
        let client = makeClient { request in
            bodies.append(try self.requestObject(request))
            let legacy = bodies.count == 1
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: legacy ? 400 : 201, httpVersion: nil,
                                           headerFields: ["Content-Type": "application/json"])!
            return (response, Data((legacy
                ? #"{"error":"Network document write boundary rejects unexpected field expectedCollection"}"#
                : #"{"id":"attachment-1"}"#).utf8))
        }
        let created = try await client.createAttachment(patientId: "patient-1", payload: try collectionPayload(),
                                                        credentials: creds, sessionCookie: cookie, ambulatoryId: "amb-1")
        XCTAssertEqual(created.id, "attachment-1")
        XCTAssertEqual(bodies.count, 2)
        XCTAssertNotNil(bodies[0]["expectedCollection"])
        XCTAssertNil(bodies[1]["expectedCollection"])
        XCTAssertEqual(Set(bodies[1].keys), Set(["name", "path", "data", "type", "size"]))
    }

    func testAttachmentListDecodesHostCurrentness() throws {
        let decoded = try JSONDecoder().decode([HomeBaseAttachmentSummary].self, from: Data(#"[{"id":"a1","patientId":"p1","name":"n","type":"t","size":1,"path":"p","currentness":{"sourceRef":"\#(String(repeating: "d", count: 64))","revision":3,"freshnessEpoch":2}}]"#.utf8))
        XCTAssertEqual(decoded.first?.currentness, HomeBaseAttachmentCurrentness(sourceRef: String(repeating: "d", count: 64), revision: 3, freshnessEpoch: 2))
    }

    func testLoginUsesPairedNativeRouteWithoutSourceSurfaceAuthority() async throws {
        let client = makeClient { request in
            if request.url?.path == "/api/auth/check" { return try self.legacyUnlockCheck(request) }
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
            XCTAssertNil(request.value(forHTTPHeaderField: "X-MediFlow-Source-Surface"))
            XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/auth/native/login")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")

            let body = try self.readRequestBody(from: request)
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(payload["username"] as? String, "doctor")
            XCTAssertEqual(payload["password"] as? String, "1992")

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: [
                    "Content-Type": "application/json",
                    "Set-Cookie": "mediflow_session=session-123; Path=/; HttpOnly; SameSite=Lax",
                ]
            )!
            return (response, Data(#"{"success":true,"id":"user-1","username":"doctor","displayName":"Dott.ssa Qax","ambulatoryName":"Centro Salute","role":"admin","encryptedMasterKey":"d3JhcHBlZE1L","salt":"c2FsdA=="}"#.utf8))
        }

        let result = try await client.login(username: "doctor", password: "1992", credentials: creds)

        XCTAssertEqual(result.sessionCookie, "mediflow_session=session-123")
        XCTAssertEqual(result.encryptedMasterKey, "d3JhcHBlZE1L", "login must surface the wrapped master key")
        XCTAssertEqual(result.salt, "c2FsdA==", "login must surface the PBKDF2 salt for the field crypto")
        XCTAssertEqual(result.id, "user-1")
        XCTAssertEqual(result.username, "doctor")
        XCTAssertEqual(result.displayName, "Dott.ssa Qax")
        XCTAssertEqual(result.ambulatoryName, "Centro Salute")
        XCTAssertEqual(result.role, "admin")
    }

    func testLoginRejectsMissingPairedCredentialsBeforeNetwork() async {
        let client = makeClient { _ in
            XCTFail("missing paired credentials must not create a request")
            throw URLError(.badServerResponse)
        }

        do {
            _ = try await client.login(
                username: "doctor",
                password: "1992",
                credentials: HomeBasePairedCredentials(clientId: "", clientToken: "")
            )
            XCTFail("missing paired credentials must fail")
        } catch {
            XCTAssertEqual(error as? HomeBaseClientError, .contract)
        }
    }

    func testV3LoginSendsVerifierAndUnlocksWebCryptoMasterKey() async throws {
        let vector = try v3Vector()
        var paths: [String] = []
        let client = makeClient { request in
            let path = try XCTUnwrap(request.url?.path); paths.append(path)
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil,
                headerFields: path.hasSuffix("login") ? ["Set-Cookie": "mediflow_session=v3-session; Path=/; HttpOnly"] : nil)!
            if path == "/api/auth/check" {
                XCTAssertNil(request.value(forHTTPHeaderField: "Cookie"))
                XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Paired-Client-Id"), self.creds.clientId)
                XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Paired-Client-Token"), self.creds.clientToken)
                return (response, try JSONSerialization.data(withJSONObject: ["status": "ok", "isSetup": true,
                    "archiveGeneration": "synthetic-generation", "unlock": ["credential": "passphrase", "kdfVersion": 3, "salt": vector["salt"]!]]))
            }
            let input = try self.requestObject(request)
            XCTAssertEqual(Set(input.keys), ["username", "verifier"])
            XCTAssertEqual(input["verifier"] as? String, vector["verifier"])
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cache-Control"), "no-store")
            XCTAssertFalse(String(data: try self.readRequestBody(from: request), encoding: .utf8)!.contains(vector["passphrase"]!))
            return (response, try JSONSerialization.data(withJSONObject: ["success": true, "id": "synthetic-v3-user",
                "archiveGeneration": "synthetic-generation", "encryptedMasterKey": vector["wrappedMasterKey"]!, "salt": vector["salt"]!]))
        }
        let result = try await client.login(username: "doctor", password: vector["passphrase"]!, credentials: creds)
        XCTAssertEqual(result.masterKey?.withUnsafeBytes { Data($0).map { String(format: "%02x", $0) }.joined() }, vector["rawMasterKeyHex"])
        XCTAssertEqual(paths, ["/api/auth/check", "/api/auth/native/login"])
    }

    func testV3RejectsMissingUnknownParametersAndPassphraseOnLegacyWithoutPostingSecret() async throws {
        let replies: [[String: Any]] = [
            ["status": "ok", "isSetup": true],
            ["status": "ok", "isSetup": true, "unlock": ["credential": "passphrase", "kdfVersion": 4, "salt": "AAECAwQFBgcICQoLDA0ODw=="]],
            ["status": "ok", "isSetup": true, "unlock": ["credential": "passphrase", "kdfVersion": 3, "salt": "invalid"]],
            ["status": "ok", "isSetup": true, "unlock": ["credential": "pin"]],
        ]
        for reply in replies {
            var requests = 0
            let client = makeClient { request in
                requests += 1; XCTAssertEqual(request.url?.path, "/api/auth/check")
                return (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                        try JSONSerialization.data(withJSONObject: reply))
            }
            do { _ = try await client.login(username: "doctor", password: "Synthetic strong passphrase", credentials: creds); XCTFail("Must fail closed") }
            catch { XCTAssertEqual(requests, 1) }
        }
    }

    func testV3CorruptWrappingRetiresReturnedSessionWithoutLegacyRetry() async throws {
        let vector = try v3Vector()
        var paths: [String] = []
        let client = makeClient { request in
            let path = request.url!.path; paths.append(path)
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil,
                headerFields: path.hasSuffix("login") ? ["Set-Cookie": "mediflow_session=v3-rejected; Path=/; HttpOnly"] : nil)!
            if path == "/api/auth/check" {
                return (response, try JSONSerialization.data(withJSONObject: ["status": "ok", "isSetup": true, "archiveGeneration": "synthetic-generation",
                    "unlock": ["credential": "passphrase", "kdfVersion": 3, "salt": vector["salt"]!]]))
            }
            if path.hasSuffix("logout") {
                XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "mediflow_session=v3-rejected")
                return (response, Data(#"{"success":true}"#.utf8))
            }
            return (response, try JSONSerialization.data(withJSONObject: ["success": true, "id": "synthetic-v3-user",
                "archiveGeneration": "synthetic-generation", "encryptedMasterKey": "v3:corrupt", "salt": vector["salt"]!]))
        }
        do { _ = try await client.login(username: "doctor", password: vector["passphrase"]!, credentials: creds); XCTFail("Must deny corrupt wrapping") }
        catch { XCTAssertEqual(error as? HomeBaseClientError, .contract) }
        XCTAssertEqual(paths, ["/api/auth/check", "/api/auth/native/login", "/api/auth/native/logout"])
    }

    func testRemoteOriginRequiresConfirmedValidPin() throws {
        for host in ["192.0.2.1", "homebase.local"] {
            for pin in ["", "aa", String(repeating: "z", count: 64)] {
                XCTAssertThrowsError(try HomeBaseConnectionConfiguration(serverURLString: ["https:", "", "\(host):3443"].joined(separator: "/"), tlsPin: pin).serverURL())
            }
            XCTAssertNoThrow(try HomeBaseConnectionConfiguration(serverURLString: ["https:", "", "\(host):3443"].joined(separator: "/"), tlsPin: String(repeating: "a", count: 64)).serverURL())
        }
        XCTAssertNoThrow(try HomeBaseConnectionConfiguration(serverURLString: "https://127.0.0.1:3443").serverURL())
        XCTAssertNoThrow(try HomeBaseConnectionConfiguration(serverURLString: ["https:", "", "[::1]:3443"].joined(separator: "/")).serverURL())
    }

    func testEquivalentLoopbackOriginsDoNotRequireAPin() throws {
        for host in ["localhost", "127.0.0.1", "127.0.0.2", "127.255.255.254", "[::1]",
                     "[0:0:0:0:0:0:0:1]", "[0::1]", "[::ffff:127.0.0.1]",
                     "[::ffff:7f00:2]", "[0:0:0:0:0:ffff:7f00:1]"] {
            let origin = ["https:", "", "\(host):3443"].joined(separator: "/")
            XCTAssertNoThrow(try HomeBaseConnectionConfiguration(serverURLString: origin).serverURL(), host)
        }
    }

    func testRemoteOrMalformedHostsCannotUseTheLoopbackException() {
        for host in ["192.0.2.1", "homebase.local", "localhost.invalid", "127.0.0.1.attacker",
                     "127.0.0.999", "[::2]", "[::ffff:192.0.2.1]", "[0:0:0:0:0:ffff:c000:201]"] {
            let origin = ["https:", "", "\(host):3443"].joined(separator: "/")
            XCTAssertThrowsError(try HomeBaseConnectionConfiguration(serverURLString: origin).serverURL(), host)
        }
    }

    private func v3Vector() throws -> [String: String] {
        let native = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let value = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: native.appendingPathComponent("contracts/crypto-golden-vectors.v3.json"))) as? [String: Any])
        return value.compactMapValues { $0 as? String }
    }

    func testRealV3HTTPSLoginAndLogout() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let url = environment["MEDIFLOW_NATIVE_AUTH_SMOKE_URL"],
              let pin = environment["MEDIFLOW_NATIVE_AUTH_SMOKE_TLS_PIN"] else {
            throw XCTSkip("Run the isolated native-v3-login integration harness for real HTTPS host/client coverage")
        }
        let vector = try v3Vector()
        let username = ["synthetic", "v3", "user"].joined(separator: "-")
        let client = HomeBasePatientsClient(configuration: HomeBaseConnectionConfiguration(serverURLString: url, tlsPin: pin))
        let paired = HomeBasePairedCredentials(clientId: "synthetic-v3-client", clientToken: "synthetic-v3-token")
        do {
            _ = try await client.login(username: username, password: vector["passphrase"]! + "wrong", credentials: paired)
            XCTFail("Wrong passphrase must not create a session")
        } catch {
            guard case .httpStatus(401, _) = error as? HomeBaseClientError else { return XCTFail("Expected credential denial: \(error)") }
        }
        let result = try await client.login(username: username, password: vector["passphrase"]!, credentials: paired)
        XCTAssertEqual(result.masterKey?.withUnsafeBytes { Data($0).map { String(format: "%02x", $0) }.joined() }, vector["rawMasterKeyHex"])
        XCTAssertEqual(result.id, "synthetic-v3-user")
        let logout = try await client.logout(credentials: paired, sessionCookie: result.sessionCookie)
        XCTAssertTrue(logout.success)
    }

    func testLogoutAcceptsExactEmpty204AcknowledgementWithoutRetry() async throws {
        var requestCount = 0
        let client = makeClient { request in
            requestCount += 1
            self.assertLogoutRequest(request)
            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url), statusCode: 204, httpVersion: nil, headerFields: nil
            )!
            return (response, Data())
        }

        let acknowledgement = try await client.logout(credentials: creds, sessionCookie: cookie)

        XCTAssertEqual(acknowledgement, HomeBaseMutationAcknowledgement(success: true))
        XCTAssertEqual(requestCount, 1)
    }

    func testLogoutRejectsNonempty204BodyAsContractWithoutRetry() async {
        var requestCount = 0
        let client = makeClient { request in
            requestCount += 1
            self.assertLogoutRequest(request)
            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url), statusCode: 204, httpVersion: nil, headerFields: nil
            )!
            return (response, Data("unexpected".utf8))
        }

        do {
            _ = try await client.logout(credentials: creds, sessionCookie: cookie)
            XCTFail("A nonempty 204 body must fail the acknowledgement contract")
        } catch let error as HomeBaseClientError {
            XCTAssertEqual(error, .contract)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
        XCTAssertEqual(requestCount, 1)
    }

    func testLogoutKeepsJson2xxAcknowledgementCompatibility() async throws {
        var requestCount = 0
        let client = makeClient { request in
            requestCount += 1
            self.assertLogoutRequest(request)
            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (response, Data(#"{"success":true}"#.utf8))
        }

        let acknowledgement = try await client.logout(credentials: creds, sessionCookie: cookie)

        XCTAssertEqual(acknowledgement, HomeBaseMutationAcknowledgement(success: true))
        XCTAssertEqual(requestCount, 1)
    }

    func testLogoutRejectsEmpty200AcknowledgementAsContractWithoutRetry() async {
        var requestCount = 0
        let client = makeClient { request in
            requestCount += 1
            self.assertLogoutRequest(request)
            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: nil
            )!
            return (response, Data())
        }

        do {
            _ = try await client.logout(credentials: creds, sessionCookie: cookie)
            XCTFail("An empty 200 body must fail the acknowledgement contract")
        } catch let error as HomeBaseClientError {
            XCTAssertEqual(error, .contract)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
        XCTAssertEqual(requestCount, 1)
    }

    func testLogoutPreservesNon2xxTypedFailuresWithoutRetry() async {
        for (statusCode, message) in [(401, "Sessione non valida"), (409, "Logout in conflitto")] {
            var requestCount = 0
            let client = makeClient { request in
                requestCount += 1
                self.assertLogoutRequest(request)
                let response = HTTPURLResponse(
                    url: try XCTUnwrap(request.url), statusCode: statusCode, httpVersion: nil,
                    headerFields: ["Content-Type": "application/json"]
                )!
                return (response, Data("{\"error\":\"\(message)\"}".utf8))
            }

            do {
                _ = try await client.logout(credentials: creds, sessionCookie: cookie)
                XCTFail("Expected HTTP \(statusCode) failure")
            } catch let error as HomeBaseClientError {
                XCTAssertEqual(error, .httpStatus(statusCode, message))
            } catch {
                XCTFail("Unexpected error: \(error)")
            }
            XCTAssertEqual(requestCount, 1)
        }
    }

    private func legacyUnlockCheck(_ request: URLRequest) throws -> (HTTPURLResponse, Data) {
        XCTAssertEqual(request.httpMethod, "GET")
        XCTAssertNil(request.value(forHTTPHeaderField: "Cookie"))
        XCTAssertNil(request.value(forHTTPHeaderField: "X-MediFlow-Source-Surface"))
        XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
        XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
        let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: nil)!
        return (response, Data(#"{"status":"ok","isSetup":true,"unlock":{"credential":"pin"}}"#.utf8))
    }

    func testFetchPatientsUsesPairedHeadersAndAmbulatoryCookie() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Source-Surface"), "native")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
            XCTAssertEqual(
                request.value(forHTTPHeaderField: "Cookie"),
                "mediflow_session=session-123; ambulatory_id=amb-42"
            )
            XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/patients")

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            let data = """
            [
              {
                "id": "patient-1",
                "firstName": "Xdemo",
                "lastName": "Zcase",
                "birthDate": "1970-01-01T00:00:00Z",
                "taxCode": "\(demoIdentifier(94))",
                "isAdi": false,
                "isArchived": false,
                "version": 7,
                "updatedAt": "2026-04-18T09:30:00Z"
              }
            ]
            """.data(using: .utf8)!
            return (response, data)
        }

        let patients = try await client.fetchPatients(
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: " amb-42 "
        )

        XCTAssertEqual(patients.count, 1)
        XCTAssertEqual(patients.first?.id, "patient-1")
        XCTAssertEqual(patients.first?.version, 7)
    }

    func testFetchNetworkAmbulatoriesDecodesVersionedContractFields() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.url?.path, "/api/v1/network/ambulatories")
            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (response, Data(#"[{"id":"amb-1","name":"Centro","address":"Via Demo 1","parentId":"amb-parent","type":"live","description":"Sede principale","isDefault":true,"version":7,"createdAt":"2026-07-10T08:00:00.000Z"}]"#.utf8))
        }

        let ambulatories = try await client.fetchNetworkAmbulatories(
            credentials: creds, sessionCookie: cookie, ambulatoryId: nil)

        XCTAssertEqual(ambulatories.first?.parentId, "amb-parent")
        XCTAssertEqual(ambulatories.first?.description, "Sede principale")
        XCTAssertEqual(ambulatories.first?.version, 7)
    }

    func testFetchPatientsIncludeDeletedAddsQueryAndDecodesTombstoneFields() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/patients?includeDeleted=true"
            )

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            let data = """
            [
              {
                "id": "patient-deleted-1",
                "firstName": "Xdemo",
                "lastName": "Zcase",
                "birthDate": null,
                "taxCode": "\(demoIdentifier(94))",
                "isAdi": false,
                "isArchived": false,
                "version": 8,
                "updatedAt": "2026-07-08T09:31:00.000Z",
                "deletedAt": "2026-07-08T09:30:00.000Z",
                "deletionReason": "ENC:iv:cipher"
              }
            ]
            """.data(using: .utf8)!
            return (response, data)
        }

        let patients = try await client.fetchPatients(
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil,
            includeDeleted: true
        )

        XCTAssertEqual(patients.first?.id, "patient-deleted-1")
        XCTAssertEqual(patients.first?.version, 8)
        XCTAssertNotNil(patients.first?.deletedAt)
        XCTAssertEqual(patients.first?.deletionReason, "ENC:iv:cipher")
    }

    func testFetchPatientsIncludeDiagnosesPreservesCiphertextAndOptInDefault() async throws {
        var requests = 0
        let client = makeClient { request in
            requests += 1
            XCTAssertEqual(request.httpMethod, "GET")
            let url = try XCTUnwrap(request.url)
            let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
            if requests == 1 {
                XCTAssertEqual(url.absoluteString, "https://localhost:3443/api/v1/network/patients?include=diagnoses")
                return (response, Data(#"[{"id":"patient-1","firstName":"Xone","lastName":"Zcase","birthDate":"1970-01-01T00:00:00.000Z","taxCode":"\#(demoIdentifier(76))","isAdi":false,"isArchived":false,"version":2,"updatedAt":"2026-07-09T08:30:00Z","diagnoses":"ENC:iv:ciphertext"}]"#.utf8))
            }
            XCTAssertEqual(url.absoluteString, "https://localhost:3443/api/v1/network/patients")
            return (response, Data(#"[{"id":"patient-1","firstName":"Xone","lastName":"Zcase","birthDate":"1970-01-01T00:00:00.000Z","taxCode":"\#(demoIdentifier(76))","isAdi":false,"isArchived":false,"version":2,"updatedAt":"2026-07-09T08:30:00Z"}]"#.utf8))
        }

        let withDiagnoses = try await client.fetchPatients(
            credentials: creds, sessionCookie: cookie, ambulatoryId: nil, includeDiagnoses: true)
        let withoutDiagnoses = try await client.fetchPatients(
            credentials: creds, sessionCookie: cookie, ambulatoryId: nil, includeDiagnoses: false)

        XCTAssertEqual(withDiagnoses.first?.diagnoses, "ENC:iv:ciphertext")
        XCTAssertNil(withoutDiagnoses.first?.diagnoses)
    }

    func testProfileReadPreservesCiphertextAndPairedScope() async throws {
        let key = SymmetricKey(data: Data(repeating: 7, count: 32))
        let address = try XCTUnwrap(CryptoService.encryptField("Via sintetica 1", masterKey: key))
        var calls = 0
        let client = makeClient { request in
            calls += 1
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.url?.path, "/api/v1/network/patients/fixture-1")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), self.creds.clientId)
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), self.creds.clientToken)
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"),
                calls == 1 ? self.cookie + "; ambulatory_id=AMB-1" : self.cookie)
            let data = try JSONSerialization.data(withJSONObject: [
                "id": "fixture-1", "firstName": "Host", "lastName": "Synthetic",
                "taxCode": "SYNTHETIC", "version": 7, "address": address, "notes": "ENC:opaque"])
            return (HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200,
                httpVersion: nil, headerFields: nil)!, data)
        }
        for scope in ["AMB-1", nil] as [String?] {
            let detail = try await client.fetchPatient(id: "fixture-1", credentials: creds,
                sessionCookie: cookie, ambulatoryId: scope)
            XCTAssertEqual(detail.firstName, "Host")
            XCTAssertEqual(detail.version, 7)
            XCTAssertEqual(detail.address, address)
            XCTAssertEqual(detail.notes, "ENC:opaque")
            XCTAssertEqual(PatientFieldCrypto.decryptStringField(detail.address, masterKey: key), "Via sintetica 1")
        }
        XCTAssertEqual(calls, 2)
    }

    func testProfileRequestsPreserveHostRejectionsWithoutRetry() async throws {
        for status in [401, 403, 404, 500] {
            var calls = 0
            let client = makeClient { request in
                calls += 1
                XCTAssertEqual(request.url?.path, "/api/v1/network/patients/fixture-1")
                return (HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: status,
                    httpVersion: nil, headerFields: nil)!, Data(#"{"error":"Synthetic rejection"}"#.utf8))
            }
            for write in [false, true] {
                do {
                    if write {
                        _ = try await client.updatePatient(patientId: "fixture-1",
                            payload: .init(version: 1, firstName: "Synthetic"), credentials: creds,
                            sessionCookie: cookie, ambulatoryId: "AMB-1")
                    } else {
                        _ = try await client.fetchPatient(id: "fixture-1", credentials: creds,
                            sessionCookie: cookie, ambulatoryId: "AMB-1")
                    }
                    XCTFail("Expected host rejection")
                } catch let HomeBaseClientError.httpStatus(code, _) {
                    XCTAssertEqual(code, status)
                }
            }
            XCTAssertEqual(calls, 2)
        }
    }

    func testProfileRequestsPreserveTransportFailureWithoutRetry() async throws {
        var calls = 0
        let client = makeClient { _ in
            calls += 1
            throw URLError(.cannotConnectToHost)
        }
        for write in [false, true] {
            do {
                if write {
                    _ = try await client.updatePatient(patientId: "fixture-1",
                        payload: .init(version: 1, firstName: "Synthetic"), credentials: creds,
                        sessionCookie: cookie, ambulatoryId: "AMB-1")
                } else {
                    _ = try await client.fetchPatient(id: "fixture-1", credentials: creds,
                        sessionCookie: cookie, ambulatoryId: "AMB-1")
                }
                XCTFail("Expected transport failure")
            } catch let HomeBaseClientError.transport(issue) {
                XCTAssertEqual(issue, .unreachable)
            }
        }
        XCTAssertEqual(calls, 2)
    }

    func testFetchPatientSurfacesHomeBaseStatusMessage() async {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/patients/patient-404")

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 403,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (response, Data(#"{"error":"Network scope unavailable"}"#.utf8))
        }

        do {
            _ = try await client.fetchPatient(
                id: "patient-404",
                credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
                sessionCookie: "mediflow_session=session-123",
                ambulatoryId: nil
            )
            XCTFail("Expected home-base status error")
        } catch let error as HomeBaseClientError {
            XCTAssertEqual(error, .httpStatus(403, "Network scope unavailable"))
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    func testSearchDrugsUsesNetworkCatalogRouteAndDecodesHostShape() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
            XCTAssertEqual(
                request.value(forHTTPHeaderField: "Cookie"),
                "mediflow_session=session-123; ambulatory_id=amb-42"
            )
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/drugs?q=amoxi&limit=10"
            )

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            let data = """
            [
              {
                "aic": "012345678",
                "name": "Amoxicillina 1g compresse",
                "activePrinciple": "Amoxicillina",
                "company": "AIFA Test",
                "packaging": "12 compresse",
                "class": "A",
                "price": 560,
                "atc": "J01CA04"
              }
            ]
            """.data(using: .utf8)!
            return (response, data)
        }

        let drugs = try await client.searchDrugs(
            query: " amoxi ",
            limit: 10,
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: "amb-42"
        )

        XCTAssertEqual(drugs, [
            HomeBaseDrugSummary(
                aic: "012345678",
                name: "Amoxicillina 1g compresse",
                activePrinciple: "Amoxicillina",
                company: "AIFA Test",
                packaging: "12 compresse",
                drugClass: "A",
                price: 560,
                atc: "J01CA04"
            )
        ])
    }

    func testSearchExemptionsUsesNetworkCatalogRouteAndDecodesHostShape() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/exemptions?q=c01&limit=10"
            )

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            let data = """
            [
              {
                "code": "C01",
                "description": "Invalidi civili totali",
                "type": "nazionale",
                "source": "fixture",
                "startDate": null,
                "endDate": null,
                "isPharma": true,
                "isSpecialist": false,
                "isNational": true,
                "updatedAt": "2026-07-08T10:00:00.000Z"
              }
            ]
            """.data(using: .utf8)!
            return (response, data)
        }

        let exemptions = try await client.searchExemptions(
            query: " c01 ",
            limit: 10,
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )

        XCTAssertEqual(exemptions.count, 1)
        XCTAssertEqual(exemptions.first?.code, "C01")
        XCTAssertEqual(exemptions.first?.description, "Invalidi civili totali")
        XCTAssertEqual(exemptions.first?.isPharma, true)
        XCTAssertEqual(exemptions.first?.isSpecialist, false)
        XCTAssertEqual(exemptions.first?.isNational, true)
        XCTAssertNotNil(exemptions.first?.updatedAt)
    }

    func testSearchTerminologyUsesNetworkRouteQueryAndDecodesOpenAPIShape() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
            XCTAssertEqual(
                request.value(forHTTPHeaderField: "Cookie"),
                "mediflow_session=session-123; ambulatory_id=amb-42"
            )
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/terminology/search?system=LOINC&q=emoglobina&limit=10"
            )

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            let data = """
            [
              {
                "system": "LOINC",
                "code": "4548-4",
                "display": "Hemoglobin A1c/Hemoglobin.total in Blood",
                "displayIt": "Emoglobina A1c / emoglobina totale nel sangue",
                "defaultUnit": "%",
                "version": "2.77",
                "source": "local-static-loinc"
              }
            ]
            """.data(using: .utf8)!
            return (response, data)
        }

        let items = try await client.searchTerminology(
            system: " LOINC ",
            query: " emoglobina ",
            limit: 10,
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: "amb-42"
        )

        XCTAssertEqual(items, [
            HomeBaseTerminologyItem(
                system: "LOINC",
                code: "4548-4",
                display: "Hemoglobin A1c/Hemoglobin.total in Blood",
                displayIt: "Emoglobina A1c / emoglobina totale nel sangue",
                defaultUnit: "%",
                version: "2.77",
                source: "local-static-loinc"
            )
        ])
    }

    func testResolveTerminologyUsesNetworkRouteAndDecodesOpenAPIShape() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/terminology/resolve?system=UCUM&code=mg/dL"
            )

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            let data = """
            {
              "system": "UCUM",
              "code": "mg/dL",
              "display": "milligram per deciliter",
              "defaultUnit": "mg/dL",
              "version": null,
              "source": "local-static-ucum"
            }
            """.data(using: .utf8)!
            return (response, data)
        }

        let item = try await client.resolveTerminology(
            system: "UCUM",
            code: " mg/dL ",
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )

        XCTAssertEqual(item.system, "UCUM")
        XCTAssertEqual(item.code, "mg/dL")
        XCTAssertEqual(item.defaultUnit, "mg/dL")
        XCTAssertEqual(item.source, "local-static-ucum")
    }

    func testFetchTerminologySystemsUsesNetworkRouteAndTolerantDateDecode() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/terminology/systems"
            )

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            let data = """
            [
              {
                "system": "ATC",
                "display": "Anatomical Therapeutic Chemical",
                "version": "2026-local",
                "source": "local-aifa-drug-catalog",
                "status": "active",
                "updatedAt": "2026-07-08T10:00:00.000Z",
                "notes": "Catalogo locale derivato dai farmaci"
              }
            ]
            """.data(using: .utf8)!
            return (response, data)
        }

        let systems = try await client.fetchTerminologySystems(
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )

        XCTAssertEqual(systems.count, 1)
        XCTAssertEqual(systems.first?.system, "ATC")
        XCTAssertEqual(systems.first?.status, "active")
        XCTAssertNotNil(systems.first?.updatedAt)
        XCTAssertEqual(systems.first?.notes, "Catalogo locale derivato dai farmaci")
    }

    func testFetchEntriesUsesNetworkDiaryRouteAndDecodesVersion() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
            XCTAssertEqual(
                request.value(forHTTPHeaderField: "Cookie"),
                "mediflow_session=session-123; ambulatory_id=amb-42"
            )
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/patients/patient-1/entries?limit=12"
            )

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            let data = """
            [
              {
                "id": "entry-1",
                "patientId": "patient-1",
                "type": "note",
                "title": "Controllo telefonico",
                "date": "2026-05-02T12:00:00Z",
                "content": "Rivalutazione clinica stabile.",
                "setting": null,
                "metadata": null,
                "attachments": null,
                "deletedAt": null,
                "deletionReason": null,
                "version": 4,
                "createdAt": "2026-05-02T12:00:00Z",
                "updatedAt": "2026-05-02T12:05:00Z"
              }
            ]
            """.data(using: .utf8)!
            return (response, data)
        }

        let entries = try await client.fetchEntries(
            patientId: "patient-1",
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: "amb-42",
            limit: 12
        )

        XCTAssertEqual(entries.count, 1)
        XCTAssertEqual(entries.first?.id, "entry-1")
        XCTAssertEqual(entries.first?.version, 4)
    }

    func testFetchScopedEntriesUsesGlobalRouteAndTolerantDates() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/entries?type=note&dateFrom=2026-07-01T00:00:00Z&dateTo=2026-07-09T00:00:00Z&limit=100"
            )
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (response, Data(#"[{"id":"entry-1","patientId":"patient-1","type":"note","title":"Controllo","date":"2026-07-09T08:30:00.000Z","content":"ENC:iv:entry","setting":null,"metadata":null,"attachments":null,"deletedAt":"2026-07-09T09:00:00Z","deletionReason":"ENC:iv:reason","version":3,"createdAt":"2026-07-09T08:00:00Z","updatedAt":"2026-07-09T08:31:00.000Z"}]"#.utf8))
        }

        let entries = try await client.fetchScopedEntries(
            type: "note",
            dateFrom: Date(timeIntervalSince1970: 1_782_864_000),
            dateTo: Date(timeIntervalSince1970: 1_783_555_200),
            limit: 100,
            credentials: creds,
            sessionCookie: cookie,
            ambulatoryId: nil
        )

        XCTAssertEqual(entries.first?.id, "entry-1")
        XCTAssertEqual(entries.first?.content, "ENC:iv:entry")
        XCTAssertNotNil(entries.first?.updatedAt)
    }

    func testCreateEntryPostsNetworkDiaryPayload() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Source-Surface"), "native")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
            XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/patients/patient-1/entries")

            let body = try self.readRequestBody(from: request)
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(payload["id"] as? String, "entry-draft-1")
            XCTAssertEqual(payload["type"] as? String, "note")
            XCTAssertEqual(payload["title"] as? String, "Telefonata caregiver")
            XCTAssertEqual(payload["content"] as? String, "Riferita stabilita clinica.")
            XCTAssertEqual(payload["date"] as? String, "2026-05-02T12:00:00Z")

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 201,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (response, Data(#"{"id":"entry-2","version":1}"#.utf8))
        }

        let result = try await client.createEntry(
            patientId: "patient-1",
            payload: HomeBaseEntryCreatePayload(
                id: "entry-draft-1",
                type: "note",
                title: "Telefonata caregiver",
                date: Date(timeIntervalSince1970: 1_777_723_200),
                content: "Riferita stabilita clinica."
            ),
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )

        XCTAssertEqual(result, HomeBaseCreatedResource(id: "entry-2", version: 1))
    }

    func testUpdateEntryPutsNetworkDiaryPayload() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "PUT")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Source-Surface"), "native")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/patients/patient-1/entries/entry-1"
            )

            let body = try self.readRequestBody(from: request)
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(payload["version"] as? Int, 4)
            XCTAssertEqual(payload["type"] as? String, "phone")
            XCTAssertEqual(payload["title"] as? String, "Telefonata aggiornata")
            XCTAssertEqual(payload["content"] as? String, "Caregiver ricontattata.")
            XCTAssertNil(payload["deletedAt"])
            XCTAssertNil(payload["deletionReason"])

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (response, Data(#"{"success":true}"#.utf8))
        }

        let result = try await client.updateEntry(
            patientId: "patient-1",
            entryId: "entry-1",
            payload: HomeBaseEntryUpdatePayload(
                version: 4,
                type: "phone",
                title: "Telefonata aggiornata",
                content: "Caregiver ricontattata."
            ),
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )

        XCTAssertEqual(result, HomeBaseMutationAcknowledgement(success: true))
    }

    func testSoftDeleteEntryPutsDeletedAtAndReason() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "PUT")
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/patients/patient-1/entries/entry-1"
            )

            let body = try self.readRequestBody(from: request)
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(payload["version"] as? Int, 5)
            XCTAssertEqual(payload["deletedAt"] as? String, "2026-05-02T12:00:00Z")
            XCTAssertEqual(payload["deletionReason"] as? String, "mobile-paired-operator-cancelled")
            XCTAssertNil(payload["content"])

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (response, Data(#"{"success":true}"#.utf8))
        }

        let result = try await client.updateEntry(
            patientId: "patient-1",
            entryId: "entry-1",
            payload: HomeBaseEntryUpdatePayload(
                version: 5,
                deletedAt: Date(timeIntervalSince1970: 1_777_723_200),
                deletionReason: "mobile-paired-operator-cancelled"
            ),
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )

        XCTAssertEqual(result, HomeBaseMutationAcknowledgement(success: true))
    }

    func testRestoreEntryPutsDeletedAtAndReasonNulls() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "PUT")
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/patients/patient-1/entries/entry-1"
            )

            let body = try self.readRequestBody(from: request)
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(payload["version"] as? Int, 6)
            XCTAssertTrue(payload.keys.contains("deletedAt"))
            XCTAssertTrue(payload["deletedAt"] is NSNull)
            XCTAssertTrue(payload.keys.contains("deletionReason"))
            XCTAssertTrue(payload["deletionReason"] is NSNull)
            XCTAssertNil(payload["content"])

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (response, Data(#"{"success":true}"#.utf8))
        }

        let result = try await client.updateEntry(
            patientId: "patient-1",
            entryId: "entry-1",
            payload: HomeBaseEntryUpdatePayload(
                version: 6,
                deletedAt: nil,
                deletionReason: nil,
                shouldEncodeDeletedAt: true,
                shouldEncodeDeletionReason: true
            ),
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )

        XCTAssertEqual(result, HomeBaseMutationAcknowledgement(success: true))
    }

    func testUpdateEntrySurfacesVersionConflictPayload() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "PUT")
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/patients/patient-1/entries/entry-1"
            )

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 409,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            let data = """
            {
              "error": "Conflict",
              "code": "VERSION_CONFLICT",
              "entity": "entry",
              "recordId": "entry-1",
              "expectedVersion": 4,
              "currentVersion": 5,
              "currentUpdatedAt": "2026-05-02T12:10:00.000Z",
              "currentState": "present",
              "currentSnapshot": {
                "id": "entry-1",
                "patientId": "patient-1",
                "version": 5,
                "updatedAt": "2026-05-02T12:10:00.000Z",
                "deletedAt": null
              }
            }
            """.data(using: .utf8)!
            return (response, data)
        }

        do {
            _ = try await client.updateEntry(
                patientId: "patient-1",
                entryId: "entry-1",
                payload: HomeBaseEntryUpdatePayload(version: 4, content: "Stale"),
                credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
                sessionCookie: "mediflow_session=session-123",
                ambulatoryId: nil
            )
            XCTFail("Expected version conflict")
        } catch let error as HomeBaseClientError {
            guard case .versionConflict(let conflict) = error else {
                return XCTFail("Expected versionConflict, got \(error)")
            }
            XCTAssertEqual(conflict.code, "VERSION_CONFLICT")
            XCTAssertFalse(conflict.entity.isEmpty)
            XCTAssertNotNil(conflict.currentSnapshot)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    func testFetchTherapiesUsesNetworkTherapyRouteAndDecodesVersion() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
            XCTAssertEqual(
                request.value(forHTTPHeaderField: "Cookie"),
                "mediflow_session=session-123; ambulatory_id=amb-42"
            )
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/patients/patient-1/therapies?limit=12"
            )

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            let data = """
            [
              {
                "id": "therapy-1",
                "patientId": "patient-1",
                "drugName": "Metformina",
                "aic": null,
                "atc": "A10BA02",
                "activePrinciple": "metformina",
                "dosage": "500 mg x 2",
                "motivation": "diabete",
                "diagnosisCode": null,
                "diagnosisName": null,
                "status": "active",
                "startDate": "2026-05-02T00:00:00Z",
                "endDate": null,
                "version": 4,
                "createdAt": "2026-05-02T12:00:00Z",
                "updatedAt": "2026-05-02T12:05:00Z",
                "deletedAt": null,
                "deletionReason": null
              },
              {
                "id": "therapy-unknown",
                "patientId": "patient-1",
                "drugName": "Metformina",
                "aic": null,
                "atc": "A10BA02",
                "activePrinciple": "metformina",
                "dosage": "500 mg x 2",
                "motivation": "diabete",
                "diagnosisCode": null,
                "diagnosisName": null,
                "status": "active",
                "startDate": null,
                "endDate": null,
                "version": 4,
                "createdAt": "2026-05-02T12:00:00Z",
                "updatedAt": "2026-05-02T12:05:00Z",
                "deletedAt": null,
                "deletionReason": null
              }
            ]
            """.data(using: .utf8)!
            return (response, data)
        }

        let therapies = try await client.fetchTherapies(
            patientId: "patient-1",
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: "amb-42",
            limit: 12
        )

        XCTAssertEqual(therapies.count, 2)
        XCTAssertNotNil(therapies.first?.startDate)
        XCTAssertNil(therapies.last?.startDate)
        XCTAssertEqual(therapies.first?.id, "therapy-1")
        XCTAssertEqual(therapies.first?.version, 4)
        XCTAssertEqual(therapies.first?.status, "active")
        XCTAssertNil(therapies.first?.aic)
        XCTAssertEqual(therapies.first?.atc, "A10BA02")
    }

    func testCreateTherapyPostsNetworkTherapyPayload() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Source-Surface"), "native")
            XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/patients/patient-1/therapies")

            let body = try self.readRequestBody(from: request)
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(payload["drugName"] as? String, "Metformina")
            XCTAssertEqual(payload["aic"] as? String, "012345678")
            XCTAssertEqual(payload["atc"] as? String, "A10BA02")
            XCTAssertEqual(payload["activePrinciple"] as? String, "metformina")
            XCTAssertEqual(payload["dosage"] as? String, "500 mg x 2")
            XCTAssertEqual(payload["status"] as? String, "active")
            XCTAssertEqual(payload["startDate"] as? String, "2026-05-02T12:00:00Z")
            XCTAssertEqual(payload["motivation"] as? String, "diabete")

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 201,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (response, Data(#"{"id":"therapy-2","version":1}"#.utf8))
        }

        let result = try await client.createTherapy(
            patientId: "patient-1",
            payload: HomeBaseTherapyCreatePayload(
                drugName: "Metformina",
                aic: "012345678",
                atc: "A10BA02",
                activePrinciple: "metformina",
                dosage: "500 mg x 2",
                status: "active",
                startDate: Date(timeIntervalSince1970: 1_777_723_200),
                motivation: "diabete"
            ),
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )

        XCTAssertEqual(result, HomeBaseCreatedResource(id: "therapy-2", version: 1))
    }

    func testUpdateTherapyPutsNetworkTherapyPayloadAndClearsEndDate() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "PUT")
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/patients/patient-1/therapies/therapy-1"
            )

            let body = try self.readRequestBody(from: request)
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(payload["version"] as? Int, 4)
            XCTAssertEqual(payload["drugName"] as? String, "Metformina")
            XCTAssertEqual(payload["aic"] as? String, "")
            XCTAssertEqual(payload["atc"] as? String, "A10BA02")
            XCTAssertEqual(payload["activePrinciple"] as? String, "")
            XCTAssertEqual(payload["dosage"] as? String, "850 mg x 2")
            XCTAssertEqual(payload["status"] as? String, "suspended")
            XCTAssertEqual(payload["startDate"] as? String, "2026-05-02T12:00:00Z")
            XCTAssertTrue(payload.keys.contains("endDate"))
            XCTAssertTrue(payload["endDate"] is NSNull)
            XCTAssertEqual(payload["motivation"] as? String, "")

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (response, Data(#"{"success":true}"#.utf8))
        }

        let result = try await client.updateTherapy(
            patientId: "patient-1",
            therapyId: "therapy-1",
                payload: HomeBaseTherapyUpdatePayload(
                    version: 4,
                    drugName: "Metformina",
                    aic: "",
                    atc: "A10BA02",
                    activePrinciple: "",
                    dosage: "850 mg x 2",
                status: "suspended",
                startDate: Date(timeIntervalSince1970: 1_777_723_200),
                shouldEncodeEndDate: true,
                motivation: ""
            ),
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )

        XCTAssertEqual(result, HomeBaseMutationAcknowledgement(success: true))
    }

    func testSoftDeleteTherapyPutsDeletedAtAndReason() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "PUT")
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/patients/patient-1/therapies/therapy-1"
            )

            let body = try self.readRequestBody(from: request)
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(payload["version"] as? Int, 5)
            XCTAssertEqual(payload["deletedAt"] as? String, "2026-05-02T12:00:00Z")
            XCTAssertEqual(payload["deletionReason"] as? String, "mobile-paired-operator-cancelled")
            XCTAssertNil(payload["dosage"])

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (response, Data(#"{"success":true}"#.utf8))
        }

        let result = try await client.updateTherapy(
            patientId: "patient-1",
            therapyId: "therapy-1",
            payload: HomeBaseTherapyUpdatePayload(
                version: 5,
                deletedAt: Date(timeIntervalSince1970: 1_777_723_200),
                deletionReason: "mobile-paired-operator-cancelled"
            ),
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )

        XCTAssertEqual(result, HomeBaseMutationAcknowledgement(success: true))
    }

    func testUpdateTherapySurfacesVersionConflictPayload() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "PUT")
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/patients/patient-1/therapies/therapy-1"
            )

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 409,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            let data = """
            {
              "error": "Conflict",
              "code": "VERSION_CONFLICT",
              "entity": "therapy",
              "recordId": "therapy-1",
              "expectedVersion": 4,
              "currentVersion": 5,
              "currentUpdatedAt": "2026-05-02T12:10:00.000Z",
              "currentState": "present",
              "currentSnapshot": {
                "id": "therapy-1",
                "patientId": "patient-1",
                "version": 5,
                "updatedAt": "2026-05-02T12:10:00.000Z",
                "deletedAt": null
              }
            }
            """.data(using: .utf8)!
            return (response, data)
        }

        do {
            _ = try await client.updateTherapy(
                patientId: "patient-1",
                therapyId: "therapy-1",
                payload: HomeBaseTherapyUpdatePayload(version: 4, dosage: "stale"),
                credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
                sessionCookie: "mediflow_session=session-123",
                ambulatoryId: nil
            )
            XCTFail("Expected version conflict")
        } catch let error as HomeBaseClientError {
            guard case .versionConflict(let conflict) = error else {
                return XCTFail("Expected versionConflict, got \(error)")
            }
            XCTAssertEqual(conflict.code, "VERSION_CONFLICT")
            XCTAssertFalse(conflict.entity.isEmpty)
            XCTAssertNotNil(conflict.currentSnapshot)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    func testFetchCheckupsUsesNetworkCheckupRouteAndDecodesVersion() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/patients/patient-1/checkups?limit=12"
            )

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            let data = """
            [
              {
                "id": "checkup-1",
                "patientId": "patient-1",
                "date": "2026-05-02T12:00:00Z",
                "title": "Controllo domiciliare",
                "notes": "Pressione stabile",
                "status": "pending",
                "source": "manual",
                "version": 3,
                "createdAt": "2026-05-02T11:00:00Z",
                "updatedAt": "2026-05-02T12:00:00Z",
                "deletedAt": null,
                "deletionReason": null
              }
            ]
            """.data(using: .utf8)!
            return (response, data)
        }

        let checkups = try await client.fetchCheckups(
            patientId: "patient-1",
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil,
            limit: 12
        )

        XCTAssertEqual(checkups.first?.id, "checkup-1")
        XCTAssertEqual(checkups.first?.version, 3)
        XCTAssertEqual(checkups.first?.status, "pending")
    }

    func testFetchScopedCheckupsUsesGlobalRouteAndTolerantDates() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/checkups?dateFrom=2026-07-01T00:00:00Z&dateTo=2026-07-09T00:00:00Z&status=pending&status=completed&limit=500"
            )
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (response, Data(#"[{"id":"checkup-1","patientId":"patient-1","date":"2026-07-09T08:30:00.000Z","title":"Controllo","notes":"ENC:iv:notes","status":"pending","source":"manual","version":3,"createdAt":"2026-07-09T08:00:00Z","updatedAt":"2026-07-09T08:31:00.000Z","deletedAt":null,"deletionReason":null}]"#.utf8))
        }

        let checkups = try await client.fetchScopedCheckups(
            dateFrom: Date(timeIntervalSince1970: 1_782_864_000),
            dateTo: Date(timeIntervalSince1970: 1_783_555_200),
            status: ["pending", "completed"],
            limit: 500,
            credentials: creds,
            sessionCookie: cookie,
            ambulatoryId: nil
        )

        XCTAssertEqual(checkups.first?.id, "checkup-1")
        XCTAssertEqual(checkups.first?.notes, "ENC:iv:notes")
        XCTAssertNotNil(checkups.first?.date)
    }

    func testCreateAndUpdateCheckupUseNetworkPayloads() async throws {
        var seenMethods: [String] = []
        let client = makeClient { request in
            seenMethods.append(request.httpMethod ?? "")
            let body = try self.readRequestBody(from: request)
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])

            if request.httpMethod == "POST" {
                XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/patients/patient-1/checkups")
                XCTAssertEqual(payload["title"] as? String, "Controllo domiciliare")
                XCTAssertEqual(payload["status"] as? String, "pending")
                XCTAssertEqual(payload["date"] as? String, "2026-05-02T12:00:00Z")
                XCTAssertEqual(payload["notes"] as? String, "nota")
                XCTAssertEqual(payload["source"] as? String, "manual")
                let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 201, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                return (response, Data(#"{"id":"checkup-2","version":1}"#.utf8))
            }

            XCTAssertEqual(request.httpMethod, "PUT")
            XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/patients/patient-1/checkups/checkup-2")
            XCTAssertEqual(payload["version"] as? Int, 1)
            XCTAssertEqual(payload["status"] as? String, "completed")
            XCTAssertEqual(payload["notes"] as? String, "")
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (response, Data(#"{"success":true}"#.utf8))
        }

        let created = try await client.createCheckup(
            patientId: "patient-1",
            payload: HomeBaseCheckupCreatePayload(
                date: Date(timeIntervalSince1970: 1_777_723_200),
                title: "Controllo domiciliare",
                status: "pending",
                notes: "nota"
            ),
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )
        let updated = try await client.updateCheckup(
            patientId: "patient-1",
            checkupId: "checkup-2",
            payload: HomeBaseCheckupUpdatePayload(version: 1, status: "completed", notes: ""),
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )

        XCTAssertEqual(created, HomeBaseCreatedResource(id: "checkup-2", version: 1))
        XCTAssertEqual(updated, HomeBaseMutationAcknowledgement(success: true))
        XCTAssertEqual(seenMethods, ["POST", "PUT"])
    }

    func testSoftDeleteCheckupPutsDeletedAtAndReason() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "PUT")
            XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/patients/patient-1/checkups/checkup-1")

            let body = try self.readRequestBody(from: request)
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(payload["version"] as? Int, 4)
            XCTAssertEqual(payload["deletedAt"] as? String, "2026-05-02T12:00:00Z")
            XCTAssertEqual(payload["deletionReason"] as? String, "mobile-paired-operator-cancelled")
            XCTAssertNil(payload["title"])
            XCTAssertNil(payload["status"])
            XCTAssertNil(payload["date"])
            XCTAssertNil(payload["notes"])

            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (response, Data(#"{"success":true}"#.utf8))
        }

        let result = try await client.updateCheckup(
            patientId: "patient-1",
            checkupId: "checkup-1",
            payload: HomeBaseCheckupUpdatePayload(
                version: 4,
                deletedAt: Date(timeIntervalSince1970: 1_777_723_200),
                deletionReason: "mobile-paired-operator-cancelled"
            ),
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )

        XCTAssertEqual(result, HomeBaseMutationAcknowledgement(success: true))
    }

    func testUpdateCheckupSurfacesVersionConflictPayload() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "PUT")
            XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/patients/patient-1/checkups/checkup-1")

            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 409, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            let data = """
            {
              "error": "Conflict",
              "code": "VERSION_CONFLICT",
              "entity": "checkup",
              "recordId": "checkup-1",
              "expectedVersion": 4,
              "currentVersion": 5,
              "currentUpdatedAt": "2026-05-02T12:10:00.000Z",
              "currentState": "present",
              "currentSnapshot": {
                "id": "checkup-1",
                "patientId": "patient-1",
                "version": 5,
                "updatedAt": "2026-05-02T12:10:00.000Z",
                "deletedAt": null
              }
            }
            """.data(using: .utf8)!
            return (response, data)
        }

        do {
            _ = try await client.updateCheckup(
                patientId: "patient-1",
                checkupId: "checkup-1",
                payload: HomeBaseCheckupUpdatePayload(version: 4, title: "stale"),
                credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
                sessionCookie: "mediflow_session=session-123",
                ambulatoryId: nil
            )
            XCTFail("Expected version conflict")
        } catch let error as HomeBaseClientError {
            guard case .versionConflict(let conflict) = error else {
                return XCTFail("Expected versionConflict, got \(error)")
            }
            XCTAssertEqual(conflict.code, "VERSION_CONFLICT")
            XCTAssertFalse(conflict.entity.isEmpty)
            XCTAssertNotNil(conflict.currentSnapshot)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    func testFetchObservationsUsesNetworkObservationRouteAndDecodesVersion() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/patients/patient-1/observations?limit=12"
            )

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            let data = """
            [
              {
                "id": "observation-1",
                "patientId": "patient-1",
                "codeSystem": "LOINC",
                "code": "8480-6",
                "display": "Pressione sistolica",
                "unitSystem": "UCUM",
                "unitCode": "mm[Hg]",
                "value": "128",
                "notes": "seduto",
                "observedAt": "2026-05-02T12:00:00Z",
                "source": "manual",
                "version": 3,
                "createdAt": "2026-05-02T11:00:00Z",
                "updatedAt": "2026-05-02T12:00:00Z",
                "deletedAt": null,
                "deletionReason": null
              }
            ]
            """.data(using: .utf8)!
            return (response, data)
        }

        let observations = try await client.fetchObservations(
            patientId: "patient-1",
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil,
            limit: 12
        )

        XCTAssertEqual(observations.first?.id, "observation-1")
        XCTAssertEqual(observations.first?.version, 3)
        XCTAssertEqual(observations.first?.unitCode, "mm[Hg]")
    }

    func testCreateAndUpdateObservationUseNetworkPayloads() async throws {
        var seenMethods: [String] = []
        let client = makeClient { request in
            seenMethods.append(request.httpMethod ?? "")
            let body = try self.readRequestBody(from: request)
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])

            if request.httpMethod == "POST" {
                XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/patients/patient-1/observations")
                XCTAssertEqual(payload["codeSystem"] as? String, "LOINC")
                XCTAssertEqual(payload["code"] as? String, "8480-6")
                XCTAssertEqual(payload["display"] as? String, "Pressione sistolica")
                XCTAssertEqual(payload["unitSystem"] as? String, "UCUM")
                XCTAssertEqual(payload["unitCode"] as? String, "mm[Hg]")
                XCTAssertEqual(payload["value"] as? String, "128")
                XCTAssertEqual(payload["source"] as? String, "manual")
                let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 201, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                return (response, Data(#"{"id":"observation-2","version":1}"#.utf8))
            }

            XCTAssertEqual(request.httpMethod, "PUT")
            XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/patients/patient-1/observations/observation-2")
            XCTAssertEqual(payload["version"] as? Int, 1)
            XCTAssertEqual(payload["value"] as? String, "132")
            XCTAssertEqual(payload["notes"] as? String, "")
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (response, Data(#"{"success":true}"#.utf8))
        }

        let created = try await client.createObservation(
            patientId: "patient-1",
            payload: HomeBaseObservationCreatePayload(
                code: "8480-6",
                display: "Pressione sistolica",
                unitCode: "mm[Hg]",
                value: "128",
                observedAt: Date(timeIntervalSince1970: 1_777_723_200),
                notes: "seduto"
            ),
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )
        let updated = try await client.updateObservation(
            patientId: "patient-1",
            observationId: "observation-2",
            payload: HomeBaseObservationUpdatePayload(version: 1, value: "132", notes: ""),
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )

        XCTAssertEqual(created, HomeBaseCreatedResource(id: "observation-2", version: 1))
        XCTAssertEqual(updated, HomeBaseMutationAcknowledgement(success: true))
        XCTAssertEqual(seenMethods, ["POST", "PUT"])
    }

    func testUpdateObservationSurfacesVersionConflictPayload() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "PUT")
            XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/patients/patient-1/observations/observation-1")

            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 409, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            let data = """
            {
              "error": "Conflict",
              "code": "VERSION_CONFLICT",
              "entity": "observation",
              "recordId": "observation-1",
              "expectedVersion": 4,
              "currentVersion": 5,
              "currentUpdatedAt": "2026-05-02T12:10:00.000Z",
              "currentState": "present",
              "currentSnapshot": {
                "id": "observation-1",
                "patientId": "patient-1",
                "version": 5,
                "updatedAt": "2026-05-02T12:10:00.000Z",
                "deletedAt": null
              }
            }
            """.data(using: .utf8)!
            return (response, data)
        }

        do {
            _ = try await client.updateObservation(
                patientId: "patient-1",
                observationId: "observation-1",
                payload: HomeBaseObservationUpdatePayload(version: 4, value: "stale"),
                credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
                sessionCookie: "mediflow_session=session-123",
                ambulatoryId: nil
            )
            XCTFail("Expected version conflict")
        } catch let error as HomeBaseClientError {
            guard case .versionConflict(let conflict) = error else {
                return XCTFail("Expected versionConflict, got \(error)")
            }
            XCTAssertEqual(conflict.code, "VERSION_CONFLICT")
            XCTAssertFalse(conflict.entity.isEmpty)
            XCTAssertNotNil(conflict.currentSnapshot)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    func testSoftDeleteObservationPutsDeletedAtAndReason() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "PUT")
            XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/patients/patient-1/observations/observation-1")

            let body = try self.readRequestBody(from: request)
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(payload["version"] as? Int, 4)
            XCTAssertEqual(payload["deletedAt"] as? String, "2026-05-02T12:00:00Z")
            XCTAssertEqual(payload["deletionReason"] as? String, "mobile-paired-operator-cancelled")
            XCTAssertNil(payload["code"])
            XCTAssertNil(payload["display"])
            XCTAssertNil(payload["unitCode"])
            XCTAssertNil(payload["value"])
            XCTAssertNil(payload["observedAt"])
            XCTAssertNil(payload["notes"])

            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (response, Data(#"{"success":true}"#.utf8))
        }

        let result = try await client.updateObservation(
            patientId: "patient-1",
            observationId: "observation-1",
            payload: HomeBaseObservationUpdatePayload(
                version: 4,
                deletedAt: Date(timeIntervalSince1970: 1_777_723_200),
                deletionReason: "mobile-paired-operator-cancelled"
            ),
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )

        XCTAssertEqual(result, HomeBaseMutationAcknowledgement(success: true))
    }

    func testVersionConflictExposesStructuredFieldsAndMessage() async throws {
        let client = makeClient { request in
            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url), statusCode: 409, httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            let data = """
            {
              "error": "Conflict", "code": "VERSION_CONFLICT", "entity": "entry",
              "recordId": "entry-1", "expectedVersion": 4, "currentVersion": 5,
              "currentUpdatedAt": "2026-05-02T12:10:00.000Z", "currentState": "present",
              "currentSnapshot": { "id": "entry-1", "patientId": "patient-1", "version": 5,
                "updatedAt": "2026-05-02T12:10:00.000Z", "deletedAt": null }
            }
            """.data(using: .utf8)!
            return (response, data)
        }

        do {
            _ = try await client.updateEntry(
                patientId: "patient-1", entryId: "entry-1",
                payload: HomeBaseEntryUpdatePayload(version: 4, content: "Stale"),
                credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
                sessionCookie: "mediflow_session=session-123", ambulatoryId: nil
            )
            XCTFail("Expected version conflict")
        } catch HomeBaseClientError.versionConflict(let conflict) {
            XCTAssertEqual(conflict.entity, "entry")
            XCTAssertEqual(conflict.recordId, "entry-1")
            XCTAssertEqual(conflict.expectedVersion, 4)
            XCTAssertEqual(conflict.currentVersion, 5)
            XCTAssertEqual(conflict.currentState, "present")
            XCTAssertEqual(conflict.currentSnapshot?.version, 5)
            XCTAssertEqual(conflict.currentSnapshot?.patientId, "patient-1")
            // The user-facing message names the expected version.
            XCTAssertTrue(HomeBaseClientError.versionConflict(conflict).localizedDescription.contains("4"))
        }
    }

    func testGeneric409WithoutVersionConflictFallsBackToHttpStatus() async throws {
        let client = makeClient { request in
            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url), statusCode: 409, httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            let data = #"{"error":"Locked","message":"Risorsa bloccata da un altro processo"}"#.data(using: .utf8)!
            return (response, data)
        }

        do {
            _ = try await client.updateEntry(
                patientId: "patient-1", entryId: "entry-1",
                payload: HomeBaseEntryUpdatePayload(version: 1, content: "x"),
                credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
                sessionCookie: "mediflow_session=session-123", ambulatoryId: nil
            )
            XCTFail("Expected error")
        } catch let error as HomeBaseClientError {
            XCTAssertEqual(error, .httpStatus(409, "Risorsa bloccata da un altro processo"))
        }
    }

    func testChangePinConflictDecodesDedicatedServerCode() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.url?.path, "/api/auth/change-pin")
            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url), statusCode: 409, httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (response, Data(#"{"error":"Il PIN è stato modificato da un’altra sessione. Ricarica e riprova.","code":"PIN_CHANGE_CONFLICT","message":"Il PIN è stato modificato da un’altra sessione. Ricarica e riprova."}"#.utf8))
        }

        do {
            _ = try await client.changePin(
                currentPin: "1357",
                newPin: "2468",
                encryptedMasterKey: "v2:wrapped",
                salt: "AAECAwQFBgcICQoLDA0ODw==",
                credentials: creds,
                sessionCookie: cookie
            )
            XCTFail("Expected PIN_CHANGE_CONFLICT")
        } catch HomeBaseClientError.pinChangeConflict(let message) {
            XCTAssertEqual(message, "Il PIN è stato modificato da un’altra sessione. Ricarica e riprova.")
        }
    }

    func testAmbulatoryVersionConflictDecodesRealBoundaryPayload() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.url?.path, "/api/v1/network/ambulatories/amb-1")
            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url), statusCode: 409, httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (response, Data(#"{"error":"Conflict","code":"VERSION_CONFLICT","entity":"ambulatory","recordId":"amb-1","expectedVersion":2,"currentVersion":3,"currentUpdatedAt":null,"currentState":"present","currentSnapshot":{"id":"amb-1","version":3,"isDefault":true,"type":"live"}}"#.utf8))
        }

        do {
            _ = try await client.updateAmbulatory(
                id: "amb-1",
                payload: HomeBaseAmbulatoryUpdatePayload(expectedVersion: 2, name: "Sede"),
                credentials: creds,
                sessionCookie: cookie
            )
            XCTFail("Expected VERSION_CONFLICT")
        } catch HomeBaseClientError.versionConflict(let conflict) {
            XCTAssertEqual(conflict.entity, "ambulatory")
            XCTAssertEqual(conflict.recordId, "amb-1")
            XCTAssertEqual(conflict.expectedVersion, 2)
            XCTAssertEqual(conflict.currentVersion, 3)
            XCTAssertEqual(conflict.currentSnapshot?.version, 3)
        }
    }

    func testUpdatePatientPutsNetworkPatientPayloadWithPatchSemantics() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "PUT")
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/patients/patient-1"
            )
            let body = try self.readRequestBody(from: request)
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(payload["version"] as? Int, 5)
            XCTAssertEqual(payload["firstName"] as? String, "Xdemo")
            XCTAssertNil(payload["lastName"], "an omit-only optional left nil must be absent")
            XCTAssertEqual(payload["notes"] as? String, "ENC:synthetic-sealed-notes")
            XCTAssertEqual(payload["phone"] as? String, "06 1234")
            XCTAssertTrue(payload.keys.contains("address"), "PatchValue .null must emit an explicit null")
            XCTAssertTrue(payload["address"] is NSNull)
            XCTAssertNil(payload["caregiver"], "PatchValue .omit must be absent")
            XCTAssertEqual(payload["isArchived"] as? Bool, true, "a set isArchived flag must be sent")
            XCTAssertNil(payload["isAdi"], "an unset bool flag must be absent (encodeIfPresent)")
            XCTAssertEqual(
                payload["diagnoses"] as? String,
                "[{\"code\":\"E11.9\",\"description\":\"Diabete\",\"system\":\"ICD-10\",\"date\":\"2026-01-01T00:00:00.000Z\"}]",
                "diagnoses must be sent verbatim as the JSON-array string"
            )

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: nil
            )!
            return (response, Data(#"{"success":true}"#.utf8))
        }

        let ack = try await client.updatePatient(
            patientId: "patient-1",
            payload: HomeBasePatientUpdatePayload(
                version: 5, firstName: "Xdemo", isArchived: true, address: .null, phone: .value("06 1234"),
                notes: .value("ENC:synthetic-sealed-notes"),
                diagnoses: .value("[{\"code\":\"E11.9\",\"description\":\"Diabete\",\"system\":\"ICD-10\",\"date\":\"2026-01-01T00:00:00.000Z\"}]")
            ),
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )
        XCTAssertTrue(ack.success)
    }

    func testCreatePatientPostsNetworkPatientPayload() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Source-Surface"), "native")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
            XCTAssertEqual(
                request.value(forHTTPHeaderField: "Cookie"),
                "mediflow_session=session-123; ambulatory_id=amb-42"
            )
            XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/patients")

            let body = try self.readRequestBody(from: request)
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(payload["firstName"] as? String, "Xdata")
            XCTAssertEqual(payload["lastName"] as? String, "Zsample")
            XCTAssertEqual(payload["taxCode"] as? String, demoIdentifier(59))
            XCTAssertEqual(payload["birthDate"] as? String, "1985-08-01T00:00:00Z")
            XCTAssertEqual(payload["address"] as? String, "ENC:addr:sealed")
            XCTAssertEqual(payload["phone"] as? String, "ENC:phone:sealed")
            XCTAssertEqual(payload["caregiver"] as? String, "ENC:caregiver:sealed")
            XCTAssertEqual(payload["exemptions"] as? String, "ENC:exemptions:sealed")
            XCTAssertEqual(payload["diagnoses"] as? String, "ENC:diagnoses:sealed")
            XCTAssertEqual(payload["statusReason"] as? String, "ENC:status:sealed")
            XCTAssertEqual(payload["notes"] as? String, "ENC:notes:sealed")
            XCTAssertEqual(payload["isAdi"] as? Bool, true)
            // The create boundary rejects server-controlled fields by presence:
            // the wire payload must not carry any of them.
            for field in NetworkWriteBoundary.patientCreateServerControlledFields {
                XCTAssertNil(payload[field], "create payload must omit server-controlled \(field)")
            }

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 201,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (response, Data(#"{"id":"patient-new-1","version":1}"#.utf8))
        }

        let result = try await client.createPatient(
            payload: HomeBasePatientCreatePayload(
                firstName: "Xdata",
                lastName: "Zsample",
                taxCode: demoIdentifier(59),
                birthDate: Date(timeIntervalSince1970: 491_702_400),
                address: "ENC:addr:sealed",
                phone: "ENC:phone:sealed",
                caregiver: "ENC:caregiver:sealed",
                exemptions: "ENC:exemptions:sealed",
                diagnoses: "ENC:diagnoses:sealed",
                statusReason: "ENC:status:sealed",
                notes: "ENC:notes:sealed",
                isAdi: true
            ),
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: "amb-42"
        )

        XCTAssertEqual(result, HomeBaseCreatedResource(id: "patient-new-1", version: 1))
    }

    func testSoftDeletePatientSendsDeleteWithVersionAndReason() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "DELETE")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
            XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/patients/patient-1")

            let body = try self.readRequestBody(from: request)
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(payload["version"] as? Int, 7)
            XCTAssertEqual(payload["deletionReason"] as? String, "ENC:reason:sealed")

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (response, Data(#"{"id":"patient-1","version":8}"#.utf8))
        }

        let result = try await client.softDeletePatient(
            id: "patient-1",
            version: 7,
            sealedReason: "ENC:reason:sealed",
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )

        XCTAssertEqual(result, HomeBaseCreatedResource(id: "patient-1", version: 8))
    }

    func testRestorePatientPostsRestorePathWithVersion() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/patients/patient-1/restore"
            )

            let body = try self.readRequestBody(from: request)
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(payload["version"] as? Int, 8)

            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url),
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (response, Data(#"{"id":"patient-1","version":9}"#.utf8))
        }

        let result = try await client.restorePatient(
            id: "patient-1",
            version: 8,
            credentials: HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1"),
            sessionCookie: "mediflow_session=session-123",
            ambulatoryId: nil
        )

        XCTAssertEqual(result, HomeBaseCreatedResource(id: "patient-1", version: 9))
    }

    func testFetchNetworkAmbulatoriesDecodesScopeOptions() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(
                request.url?.absoluteString,
                "https://localhost:3443/api/v1/network/ambulatories"
            )
            let response = HTTPURLResponse(
                url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: nil
            )!
            let body = """
            [{"id":"AMB-1","name":"Centrale","address":"Via Demo 1","parentId":null,"type":"live",\
            "description":"Sede principale","isDefault":true,"version":3,"createdAt":"2026-06-01T00:00:00.000Z"},\
            {"id":"AMB-2","name":"Nord","address":null,"parentId":"AMB-1","type":"test",\
            "description":null,"isDefault":false,"version":2,"createdAt":null}]
            """
            return (response, Data(body.utf8))
        }

        let result = try await client.fetchNetworkAmbulatories(
            credentials: HomeBasePairedCredentials(clientId: "c1", clientToken: "t1"),
            sessionCookie: "mediflow_session=s1",
            ambulatoryId: nil
        )
        XCTAssertEqual(result.count, 2)
        XCTAssertEqual(result[0].id, "AMB-1")
        XCTAssertEqual(result[0].name, "Centrale")
        XCTAssertEqual(result[0].isDefault, true)
        XCTAssertEqual(result[0].version, 3)
        XCTAssertEqual(result[1].parentId, "AMB-1")
        XCTAssertNil(result[1].address, "a null address must decode as nil")
        XCTAssertNil(result[1].createdAt)
    }

    func testFetchServicePrescriptionsUsesPatientQueryAndDecodesOpenAPIShape() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
            XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/service-prescriptions?patientId=patient-1")
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (response, Data(#"[{"id":"sp-1","patientId":"patient-1","prescribedAt":"2026-07-08T08:00:00.000Z","status":"prescribed","category":"lab","priority":"D","codeSystem":"RL","serviceCode":"90.13.B","serviceName":"LDL","clinicalQuestion":null,"provider":null,"scheduledAt":null,"performedAt":null,"reportReceivedAt":null,"outcomeNote":null,"requestReference":null,"source":"manual","documentRefs":null,"notes":null,"version":2,"createdAt":"2026-07-08T08:01:00.000Z","updatedAt":"2026-07-08T08:02:00.000Z"}]"#.utf8))
        }
        let result = try await client.fetchServicePrescriptions(patientId: "patient-1", credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        XCTAssertEqual(result.first?.id, "sp-1")
        XCTAssertEqual(result.first?.version, 2)
        XCTAssertNotNil(result.first?.prescribedAt)
    }

    func testCreateAndUpdateServicePrescriptionUseCleanPayloads() async throws {
        var step = 0
        let client = makeClient { request in
            defer { step += 1 }
            if step == 0 {
                XCTAssertEqual(request.httpMethod, "POST")
                XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/service-prescriptions")
                let payload = try self.requestObject(request)
                XCTAssertEqual(payload["patientId"] as? String, "patient-1")
                XCTAssertEqual(payload["serviceName"] as? String, "Visita diabetologica")
                XCTAssertEqual(payload["status"] as? String, "prescribed")
                for field in ["version", "createdAt", "updatedAt"] { XCTAssertNil(payload[field]) }
                let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 201, httpVersion: nil, headerFields: nil)!
                return (response, Data(#"{"id":"sp-1","version":1}"#.utf8))
            }
            XCTAssertEqual(request.httpMethod, "PUT")
            XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/service-prescriptions/sp-1")
            let payload = try self.requestObject(request)
            XCTAssertEqual(payload["version"] as? Int, 2)
            XCTAssertEqual(payload["status"] as? String, "booked")
            XCTAssertTrue(payload.keys.contains("scheduledAt"))
            XCTAssertNil(payload["createdAt"])
            XCTAssertNil(payload["updatedAt"])
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (response, Data(#"{"success":true}"#.utf8))
        }
        let created = try await client.createServicePrescription(
            payload: HomeBaseServicePrescriptionCreatePayload(patientId: "patient-1", prescribedAt: fixtureDate, serviceName: "Visita diabetologica", status: "prescribed"),
            credentials: creds, sessionCookie: cookie, ambulatoryId: "amb-42")
        let ack = try await client.updateServicePrescription(
            prescriptionId: "sp-1",
            payload: HomeBaseServicePrescriptionUpdatePayload(version: 2, status: "booked", scheduledAt: .value(fixtureDate)),
            credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        XCTAssertEqual(created, HomeBaseCreatedResource(id: "sp-1", version: 1))
        XCTAssertTrue(ack.success)
    }

    func testServicePrescriptionItemsMethodsUseExactRoutesAndCleanPayloads() async throws {
        var step = 0
        let client = makeClient { request in
            defer { step += 1 }
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: step == 2 ? 201 : 200, httpVersion: nil, headerFields: nil)!
            switch step {
            case 0:
                XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/service-prescription-items?prescriptionId=sp-1")
                return (response, Data(#"[{"id":"spi-1","patientId":"patient-1","prescriptionId":"sp-1","ordinal":1,"status":"prescribed","category":"lab","codeSystem":"RL","serviceCode":"90.13.B","serviceName":"LDL","catalogEntryId":null,"catalogDisplayName":null,"matchStatus":"unmatched","confidence":null,"evidence":null,"notes":null,"scheduledAt":null,"performedAt":null,"reportReceivedAt":null,"outcomeNote":null,"version":3,"createdAt":"2026-07-08T08:01:00.000Z","updatedAt":"2026-07-08T08:02:00.000Z"}]"#.utf8))
            case 1:
                XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/service-prescription-items?patientId=patient-1")
                return (response, Data(#"[]"#.utf8))
            case 2:
                XCTAssertEqual(request.httpMethod, "POST")
                let payload = try self.requestObject(request)
                XCTAssertEqual(payload["prescriptionId"] as? String, "sp-1")
                XCTAssertEqual(payload["serviceName"] as? String, "LDL")
                XCTAssertNil(payload["patientId"])
                for field in ["version", "createdAt", "updatedAt"] { XCTAssertNil(payload[field]) }
                return (response, Data(#"{"id":"spi-1","version":1}"#.utf8))
            default:
                XCTAssertEqual(request.httpMethod, "PUT")
                XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/service-prescription-items/spi-1")
                let payload = try self.requestObject(request)
                XCTAssertEqual(payload["version"] as? Int, 3)
                XCTAssertEqual(payload["matchStatus"] as? String, "matched")
                XCTAssertTrue(payload.keys.contains("confidence"))
                XCTAssertNil(payload["createdAt"])
                XCTAssertNil(payload["updatedAt"])
                return (response, Data(#"{"success":true}"#.utf8))
            }
        }
        let byPrescription = try await client.fetchServicePrescriptionItems(patientId: nil, prescriptionId: "sp-1", credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        let byPatient = try await client.fetchServicePrescriptionItems(patientId: "patient-1", credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        let created = try await client.createServicePrescriptionItem(payload: HomeBaseServicePrescriptionItemCreatePayload(prescriptionId: "sp-1", serviceName: "LDL"), credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        let ack = try await client.updateServicePrescriptionItem(itemId: "spi-1", payload: HomeBaseServicePrescriptionItemUpdatePayload(version: 3, matchStatus: "matched", confidence: .null), credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        XCTAssertEqual(byPrescription.first?.id, "spi-1")
        XCTAssertTrue(byPatient.isEmpty)
        XCTAssertEqual(created, HomeBaseCreatedResource(id: "spi-1", version: 1))
        XCTAssertTrue(ack.success)
    }

    func testFetchServiceCatalogAndCountUseExactQueryShapes() async throws {
        var urls: [String] = []
        let client = makeClient { request in
            urls.append(request.url?.absoluteString ?? "")
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: nil)!
            if request.url?.query == "count=1" {
                return (response, Data(#"{"count":12}"#.utf8))
            }
            return (response, Data(#"[{"id":"cat-1","codeSystem":"RL","serviceCode":"90.13.B","displayName":"LDL colesterolo","category":"lab","branchCode":null,"synonyms":null,"source":"fixture","version":"2026","active":true,"importedAt":"2026-07-08T08:00:00.000Z","updatedAt":null}]"#.utf8))
        }
        let entries = try await client.fetchServiceCatalog(query: " ldl ", code: "90.13.B", limit: 25, credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        let count = try await client.fetchServiceCatalogCount(credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        XCTAssertEqual(entries.first?.serviceCode, "90.13.B")
        XCTAssertEqual(count.count, 12)
        XCTAssertEqual(urls, [
            "https://localhost:3443/api/v1/network/service-catalog?limit=25&q=ldl&code=90.13.B",
            "https://localhost:3443/api/v1/network/service-catalog?count=1",
        ])
    }

    func testProstheticPrescriptionMethodsUseCleanPayloadsAndDecodeSamples() async throws {
        var step = 0
        let client = makeClient { request in
            defer { step += 1 }
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: step == 1 ? 201 : 200, httpVersion: nil, headerFields: nil)!
            switch step {
            case 0:
                XCTAssertEqual(request.httpMethod, "GET")
                XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/prosthetic-prescriptions?patientId=patient-1")
                return (response, Data(#"[{"id":"pp-1","patientId":"patient-1","prescribedAt":"2026-07-08T08:00:00.000Z","status":"prescribed","category":"standard","isoCode":"ISO-1","description":"Ausilio","measures":null,"clinicalReason":null,"regionalPrescriptionId":null,"supplier":null,"collaudoAt":null,"collaudoOutcome":null,"source":"manual","documentRefs":null,"notes":null,"version":2,"createdAt":"2026-07-08T08:01:00.000Z","updatedAt":"2026-07-08T08:02:00.000Z"}]"#.utf8))
            case 1:
                XCTAssertEqual(request.httpMethod, "POST")
                XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/prosthetic-prescriptions")
                let payload = try self.requestObject(request)
                XCTAssertEqual(payload["description"] as? String, "Ausilio")
                for field in ["version", "createdAt", "updatedAt"] { XCTAssertNil(payload[field]) }
                return (response, Data(#"{"id":"pp-2","version":1}"#.utf8))
            default:
                XCTAssertEqual(request.httpMethod, "PUT")
                XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/prosthetic-prescriptions/pp-1")
                let payload = try self.requestObject(request)
                XCTAssertEqual(payload["version"] as? Int, 2)
                XCTAssertEqual(payload["status"] as? String, "tested")
                XCTAssertNil(payload["createdAt"])
                XCTAssertNil(payload["updatedAt"])
                return (response, Data(#"{"success":true}"#.utf8))
            }
        }
        let list = try await client.fetchProstheticPrescriptions(patientId: "patient-1", credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        let created = try await client.createProstheticPrescription(payload: HomeBaseProstheticPrescriptionCreatePayload(patientId: "patient-1", prescribedAt: fixtureDate, description: "Ausilio"), credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        let ack = try await client.updateProstheticPrescription(prescriptionId: "pp-1", payload: HomeBaseProstheticPrescriptionUpdatePayload(version: 2, status: "tested"), credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        XCTAssertEqual(list.first?.id, "pp-1")
        XCTAssertEqual(created, HomeBaseCreatedResource(id: "pp-2", version: 1))
        XCTAssertTrue(ack.success)
    }

    func testTerritorialPackDisabledResponseExplainsTheModule() async throws {
        let client = makeClient { request in
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 403, httpVersion: nil, headerFields: nil)!
            return (response, Data(#"{"code":"TERRITORIAL_PACK_DISABLED","error":"Forbidden"}"#.utf8))
        }
        do {
            _ = try await client.fetchNetworkCapabilities(credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
            XCTFail("Expected territorial denial")
        } catch {
            XCTAssertEqual(error as? HomeBaseClientError, .territorialPackDisabled)
            XCTAssertTrue(error.localizedDescription.contains("modulo lombardo"))
        }
    }

    func testDiscoveryAndRevisionMethodsUsePairedHeadersAndDecodeSamples() async throws {
        var paths: [String] = []
        let client = makeClient { request in
            paths.append(request.url?.path ?? "")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "mediflow_session=session-123")
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: nil)!
            switch request.url?.path {
            case "/api/v1/network/capabilities":
                return (response, Data(#"{"nodeId":"node-1","operatingMode":"network-home-base","protocolVersion":"1","capabilities":[{"key":"network.fse.validate","status":"available","requiresPairing":true,"description":"FSE"}]}"#.utf8))
            case "/api/v1/network/identity":
                return (response, Data(#"{"identityModel":"paired-device-plus-node-credentials","pairingBoundary":"device-pairing-separate-from-operator-login","credentialState":"session-bound","loginMode":"single-local-user-default","usernameHint":null,"displayNameHint":null,"operator":{"userId":"u1","username":"doctor","displayName":"Doctor","role":"admin","authChannel":"web"},"scope":{"policy":"session-context-else-node-default","effectiveAmbulatoryId":"amb-1","effectiveAmbulatoryName":"Centro","defaultAmbulatoryId":"amb-1","defaultAmbulatoryName":"Centro","source":"session-context"},"audit":{"actorType":"user","actorBinding":"session-user"},"limitations":[]}"#.utf8))
            case "/api/v1/network/node":
                return (response, Data(#"{"nodeId":"node-1","displayName":"Mac","role":"home-base-candidate","operatingMode":"network-home-base","protocolVersion":"1","transport":{"apiBasePath":"/api/v1","tlsRequired":true,"localTlsPort":3443}}"#.utf8))
            default:
                return (response, Data(#"{"revision":"rev-1","sourceFingerprint":"src-1","fingerprint":"fp-1"}"#.utf8))
            }
        }
        let capabilities = try await client.fetchNetworkCapabilities(credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        let identity = try await client.fetchNetworkIdentity(credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        let node = try await client.fetchNetworkNode(credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        let revision = try await client.fetchNetworkRevision(credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        XCTAssertEqual(capabilities.capabilities.first?.key, "network.fse.validate")
        XCTAssertEqual(identity.scope.effectiveAmbulatoryId, "amb-1")
        XCTAssertEqual(node.transport.localTlsPort, 3443)
        XCTAssertEqual(revision.fingerprint, "fp-1")
        XCTAssertEqual(paths, ["/api/v1/network/capabilities", "/api/v1/network/identity", "/api/v1/network/node", "/api/v1/network/revision"])
    }

    func testPatientDataRevisionSendsOnlyRevisionViewAndOptionalPatientThroughExistential() async throws {
        let revision = String(repeating: "0123456789abcdef", count: 4)
        var urls: [String] = []
        let client = makeClient { request in
            urls.append(try XCTUnwrap(request.url?.absoluteString))
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertNil(request.httpBody)
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cache-Control"), "no-store")
            XCTAssertEqual(request.cachePolicy, .reloadIgnoringLocalAndRemoteCacheData)
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Source-Surface"), "native")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "mediflow_session=session-123; ambulatory_id=amb-42")
            return (HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil,
                                    headerFields: ["Cache-Control": "private, no-store"])!,
                    Data(#"{"dataRevision":"\#(revision)"}"#.utf8))
        }
        let source: any HomeBasePatientsDataSource = client
        let list = try await source.fetchPatientDataRevision(patientId: nil, credentials: creds, sessionCookie: cookie, ambulatoryId: "amb-42")
        let selected = try await source.fetchPatientDataRevision(patientId: "patient-1", credentials: creds, sessionCookie: cookie, ambulatoryId: "amb-42")
        XCTAssertEqual(list, revision)
        XCTAssertEqual(selected, revision)
        XCTAssertEqual(urls, [
            "https://localhost:3443/api/v1/network/patients?view=revision",
            "https://localhost:3443/api/v1/network/patients?view=revision&patientId=patient-1",
        ])
    }

    func testPatientDataRevisionRecognizesPreviousServerPatientArrayWithoutFurtherRequests() async throws {
        let bodies = [
            "[]",
            #"[{"id":"patient-1","firstName":"Sintetico","lastName":"Uno","birthDate":null,"taxCode":"","isAdi":false,"isArchived":false,"version":1,"updatedAt":null}]"#,
        ]
        for body in bodies {
            var requests = 0
            let client = makeClient { request in
                requests += 1
                XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/patients?view=revision&patientId=patient-1")
                return (HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
            }
            let revision = try await client.fetchPatientDataRevision(patientId: "patient-1", credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
            XCTAssertNil(revision)
            XCTAssertEqual(requests, 1)
        }
    }

    func testPatientDataRevisionRejectsIncoherentBodies() async throws {
        let valid = String(repeating: "a", count: 64)
        let bodies = [
            #"[{"id":"patient-1"}]"#,
            #"[1]"#,
            #"{}"#,
            #"{"dataRevision":null}"#,
            #"{"dataRevision":7}"#,
            #"{"dataRevision":"\#(String(repeating: "a", count: 63))"}"#,
            #"{"dataRevision":"\#(String(repeating: "a", count: 65))"}"#,
            #"{"dataRevision":"\#(String(repeating: "A", count: 64))"}"#,
            #"{"dataRevision":"\#(String(repeating: "g", count: 64))"}"#,
            #"{"dataRevision":"\#(valid)\n"}"#,
            #"{"dataRevision":"\#(valid)","patients":1}"#,
            #"{"revision":"\#(valid)"}"#,
            #""\#(valid)""#,
            "",
            "not json",
        ]
        for body in bodies {
            let client = makeClient { request in
                (HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
            }
            do {
                _ = try await client.fetchPatientDataRevision(patientId: nil, credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
                XCTFail("Expected contract error for \(body)")
            } catch let error as HomeBaseClientError {
                XCTAssertEqual(error, .contract, body)
            }
        }
    }

    func testPatientDataRevisionPropagatesHttpAndTransportFailures() async throws {
        for status in [401, 403, 404, 500] {
            let client = makeClient { request in
                (HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: status, httpVersion: nil, headerFields: nil)!,
                 Data(#"{"error":"Synthetic denial"}"#.utf8))
            }
            do {
                _ = try await client.fetchPatientDataRevision(patientId: nil, credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
                XCTFail("Expected HTTP \(status)")
            } catch let error as HomeBaseClientError {
                XCTAssertEqual(error, .httpStatus(status, "Synthetic denial"))
            }
        }
        let offline = makeClient { _ in throw URLError(.notConnectedToInternet) }
        do {
            _ = try await offline.fetchPatientDataRevision(patientId: nil, credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
            XCTFail("Expected transport failure")
        } catch let error as HomeBaseClientError {
            XCTAssertEqual(error, .transport(.unreachable))
        }
    }

    func testPatientDataRevisionRejectsBlankPatientBeforeAnyRequest() async throws {
        var requests = 0
        let client = makeClient { request in
            requests += 1
            return (HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: nil)!, Data("[]".utf8))
        }
        for patientId in ["", "  "] {
            do {
                _ = try await client.fetchPatientDataRevision(patientId: patientId, credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
                XCTFail("Expected contract error")
            } catch let error as HomeBaseClientError {
                XCTAssertEqual(error, .contract)
            }
        }
        XCTAssertEqual(requests, 0)
    }

    func testFseValidationMethodsUseNetworkBoundaryAndDecodeResponses() async throws {
        var step = 0
        let client = makeClient { request in
            defer { step += 1 }
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: nil)!
            if step == 0 {
                XCTAssertEqual(request.httpMethod, "GET")
                XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/fse/validate-patient?patientId=patient-1")
                return (response, Data(#"{"patientId":"patient-1","hasErrors":false,"hasWarnings":true,"therapyMedication":{"total":1,"ok":1,"withErrors":0,"withWarnings":1,"errorCount":0,"warningCount":1,"items":[{"id":"t1","ok":true,"errors":[],"warnings":[{"field":"dosage","code":"LOW_SIGNAL","message":"warning"}]}]},"observationVitals":{"total":0,"ok":0,"withErrors":0,"withWarnings":0,"errorCount":0,"warningCount":0,"items":[]}}"#.utf8))
            }
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/v1/network/fse/validate-document")
            let payload = try self.requestObject(request)
            XCTAssertEqual(payload["profile"] as? String, "FSE_TEST")
            XCTAssertNotNil(payload["payload"])
            return (response, Data(#"{"ok":true,"profile":"FSE_TEST","errors":[],"warnings":[]}"#.utf8))
        }
        let patient = try await client.fetchFseValidatePatient(patientId: "patient-1", credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        let document = try await client.validateFseDocument(payload: HomeBaseFseDocumentValidationPayload(profile: "FSE_TEST", payload: .object(["id": .string("doc-1")])), credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        XCTAssertTrue(patient.hasWarnings)
        XCTAssertTrue(document.ok)
    }

    func testNewDataPlaneMethodsDispatchHttpThroughDataSourceExistential() async throws {
        var requests: [String] = []
        let client = makeClient { request in
            let method = request.httpMethod ?? "GET"
            let url = try XCTUnwrap(request.url)
            requests.append("\(method) \(url.absoluteString)")
            let statusCode = method == "POST" && (
                url.path == "/api/v1/network/ambulatories"
                    || url.path == "/api/v1/network/patients/patient-1/attachments"
            ) ? 201 : 200
            let response = HTTPURLResponse(url: url, statusCode: statusCode, httpVersion: nil, headerFields: nil)!
            switch (method, url.path) {
            case ("POST", "/api/auth/change-pin"):
                XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), self.cookie)
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
                let payload = try self.requestObject(request)
                XCTAssertEqual(payload["currentPin"] as? String, "1357")
                XCTAssertEqual(payload["newPin"] as? String, "2468")
                XCTAssertEqual(payload["encryptedMasterKey"] as? String, "v2:wrapped")
                XCTAssertEqual(payload["salt"] as? String, "AAECAwQFBgcICQoLDA0ODw==")
                return (response, Data(#"{"success":true,"message":"PIN aggiornato con successo."}"#.utf8))
            case ("POST", "/api/auth/native/logout"):
                XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), self.cookie)
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
                return (response, Data(#"{"success":true}"#.utf8))
            case ("PUT", "/api/auth/profile"):
                XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), self.cookie)
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
                let payload = try self.requestObject(request)
                XCTAssertNil(payload["id"])
                XCTAssertEqual(payload["expectedVersion"] as? String, "opaque-profile-version")
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-archive-generation"), "synthetic-generation")
                XCTAssertEqual(payload["displayName"] as? String, "Dott.ssa Qax")
                XCTAssertEqual(payload["ambulatoryName"] as? String, "Centro Salute")
                return (response, Data(#"{"userId":"user-1","username":"synthetic","displayName":"Dott.ssa Qax","ambulatoryName":"Centro Salute","profileVersion":"opaque-profile-version","archiveGeneration":"synthetic-generation","changed":true}"#.utf8))
            case ("POST", "/api/v1/network/ambulatories"):
                let payload = try self.requestObject(request)
                XCTAssertEqual(payload["id"] as? String, "amb-new")
                XCTAssertEqual(payload["name"] as? String, "Sede Nuova")
                XCTAssertEqual(payload["type"] as? String, "test")
                XCTAssertEqual(payload["isDefault"] as? Bool, false)
                return (response, Data(#"{"success":true,"id":"amb-new","version":1,"affectedAmbulatories":[{"id":"amb-new","version":1}]}"#.utf8))
            case ("PUT", "/api/v1/network/ambulatories/amb-new"):
                let payload = try self.requestObject(request)
                XCTAssertEqual(payload["version"] as? Int, 1)
                XCTAssertEqual(payload["name"] as? String, "Sede Aggiornata")
                XCTAssertTrue(payload.keys.contains("description"))
                XCTAssertEqual(payload["description"] as? NSNull, NSNull())
                return (response, Data(#"{"success":true,"version":2,"affectedAmbulatories":[{"id":"amb-old","version":4},{"id":"amb-new","version":2}]}"#.utf8))
            case ("GET", "/api/v1/network/checkups"):
                return (response, Data(#"[]"#.utf8))
            case ("GET", "/api/v1/network/entries"):
                return (response, Data(#"[]"#.utf8))
            case ("GET", "/api/v1/network/patients"):
                return (response, Data(#"[]"#.utf8))
            case ("GET", "/api/v1/network/service-prescriptions"):
                return (response, Data(#"[]"#.utf8))
            case ("POST", "/api/v1/network/service-prescriptions"):
                return (response, Data(#"{"id":"sp-1","version":1}"#.utf8))
            case ("PUT", "/api/v1/network/service-prescriptions/sp-1"):
                return (response, Data(#"{"success":true}"#.utf8))
            case ("GET", "/api/v1/network/service-prescription-items"):
                return (response, Data(#"[]"#.utf8))
            case ("POST", "/api/v1/network/service-prescription-items"):
                return (response, Data(#"{"id":"spi-1","version":1}"#.utf8))
            case ("PUT", "/api/v1/network/service-prescription-items/spi-1"):
                return (response, Data(#"{"success":true}"#.utf8))
            case ("GET", "/api/v1/network/service-catalog") where url.query == "count=1":
                return (response, Data(#"{"count":1}"#.utf8))
            case ("GET", "/api/v1/network/service-catalog"):
                return (response, Data(#"[]"#.utf8))
            case ("GET", "/api/v1/network/prosthetic-prescriptions"):
                return (response, Data(#"[]"#.utf8))
            case ("POST", "/api/v1/network/prosthetic-prescriptions"):
                return (response, Data(#"{"id":"pp-1","version":1}"#.utf8))
            case ("PUT", "/api/v1/network/prosthetic-prescriptions/pp-1"):
                return (response, Data(#"{"success":true}"#.utf8))
            case ("GET", "/api/v1/network/patients/patient-1/attachments"):
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
                XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), self.cookie)
                XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Source-Surface"), "native")
                return (response, Data(#"[{"id":"attachment-1","patientId":"patient-1","name":"ENC:name:value","type":"application/pdf","size":3,"path":"ENC:path:value","summarySnapshot":null,"parseEvidenceArtifactSnapshot":null,"ocrQueueState":"pending","ocrQueueReason":"paired_upload","ocrQueueUpdatedAt":"2026-07-10T10:11:12.123Z","ocrReplayArtifactSnapshot":null,"createdAt":"2026-07-10T10:11:13.456Z"}]"#.utf8))
            case ("GET", "/api/v1/network/patients/patient-1/attachments/attachment-1"):
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
                XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), self.cookie)
                XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Source-Surface"), "native")
                return (response, Data(#"{"id":"attachment-1","patientId":"patient-1","name":"ENC:name:value","type":"application/pdf","size":3,"path":"ENC:path:value","summarySnapshot":null,"parseEvidenceArtifactSnapshot":null,"ocrQueueState":"pending","ocrQueueReason":"paired_upload","ocrQueueUpdatedAt":"2026-07-10T10:11:12.123Z","ocrReplayArtifactSnapshot":null,"createdAt":"2026-07-10T10:11:13.456Z","data":"ENC:data:value"}"#.utf8))
            case ("POST", "/api/v1/network/patients/patient-1/attachments"):
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
                XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), self.cookie)
                XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Source-Surface"), "native")
                XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
                return (response, Data(#"{"id":"attachment-2"}"#.utf8))
            case ("POST", "/api/v1/network/visit-draft"):
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
                XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), self.cookie)
                XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Source-Surface"), "native")
                XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
                let payload = try self.requestObject(request)
                XCTAssertEqual(payload["transcript"] as? String, "S: quadro stabile")
                XCTAssertFalse(payload.keys.contains("patientId"))
                return (response, Data(#"{"schemaVersion":"mediflow.visit_transcript_draft.v1","draftText":"S: quadro stabile","sections":{"subjective":["quadro stabile"],"objective":[],"assessment":[],"plan":[]},"medications":[],"session":{"state":"stopped","eventCount":0,"pauseCount":0,"resumeCount":0,"recordedMs":0,"pausedMs":0,"warnings":[]},"safety":{"reviewRequired":true,"forbiddenAutoWriteCount":0,"rawAudioPersisted":false,"writesPerformed":[]}}"#.utf8))
            case ("GET", "/api/v1/network/ai-runtime"):
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
                XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), self.cookie)
                XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Source-Surface"), "native")
                return (response, Data(#"{"plane":"ai-plane-separate-from-data-plane","mode":"centralized-available","localRuntime":{"provider":"ollama","state":"configured","targetPolicy":"loopback-only","hardwareProfile":"high","clinicalModel":null,"reasoningModel":null,"ocrModel":null},"centralRuntime":{"state":"available","capabilityStatus":"available","requiresPairing":true,"executionTarget":"paired-home-base","accessMode":"status-only","executionAuthorized":false},"fabric":{"schemaVersion":"mediflow.ai.network-fabric-status.v1","contractVersion":"mediflow.ai.fabric.v1","access":"status_only","pairedExecution":"not_authorized","egressGateOpen":false,"readinessNote":"available_unqualified","fallback":"denied_by_contract","venues":{"local_process":"configured","home_base":"host_configured","on_device":"not_implemented","cloud":"egress_profile_closed"}},"fallbackPolicy":"ai-unavailable-no-automatic-fallback","rolloutGate":"lane-benchmarks-and-rollout-governance-required","surfaces":["patient-insight","smart-import","document-synthesis","treatment-reasoning"],"killSwitches":{"patientInsight":"enabled","documentSynthesis":"disabled","smartImport":"enabled","treatmentReasoning":"disabled"},"guardrails":[]}"#.utf8))
            case ("GET", "/api/v1/network/capabilities"):
                return (response, Data(#"{"nodeId":"node-1","operatingMode":"network-home-base","protocolVersion":"1","capabilities":[]}"#.utf8))
            case ("GET", "/api/v1/network/identity"):
                return (response, Data(#"{"identityModel":"paired-device-plus-node-credentials","pairingBoundary":"device-pairing-separate-from-operator-login","credentialState":"session-bound","loginMode":"single-local-user-default","usernameHint":null,"displayNameHint":null,"operator":{"userId":"u1","username":"doctor","displayName":"Doctor","role":"admin","authChannel":"web"},"scope":{"policy":"session-context-else-node-default","effectiveAmbulatoryId":"amb-1","effectiveAmbulatoryName":"Centro","defaultAmbulatoryId":"amb-1","defaultAmbulatoryName":"Centro","source":"session-context"},"audit":{"actorType":"user","actorBinding":"session-user"},"limitations":[]}"#.utf8))
            case ("GET", "/api/v1/network/node"):
                return (response, Data(#"{"nodeId":"node-1","displayName":"Mac","role":"home-base-candidate","operatingMode":"network-home-base","protocolVersion":"1","transport":{"apiBasePath":"/api/v1","tlsRequired":true,"localTlsPort":3443}}"#.utf8))
            case ("GET", "/api/v1/network/revision"):
                return (response, Data(#"{"revision":"rev-1","sourceFingerprint":"src-1","fingerprint":"fp-1"}"#.utf8))
            case ("GET", "/api/v1/network/fse/validate-patient"):
                return (response, Data(#"{"patientId":"patient-1","hasErrors":false,"hasWarnings":false,"therapyMedication":{"total":0,"ok":0,"withErrors":0,"withWarnings":0,"errorCount":0,"warningCount":0,"items":[]},"observationVitals":{"total":0,"ok":0,"withErrors":0,"withWarnings":0,"errorCount":0,"warningCount":0,"items":[]}}"#.utf8))
            case ("POST", "/api/v1/network/fse/validate-document"):
                return (response, Data(#"{"ok":true,"profile":"FSE_TEST","errors":[],"warnings":[]}"#.utf8))
            default:
                XCTFail("Unexpected request \(method) \(url.absoluteString)")
                return (response, Data(#"{}"#.utf8))
            }
        }
        let source: any HomeBasePatientsDataSource = client
        let attachmentPayload = try ClinicalFieldCrypto.sealAttachmentCreatePayload(
            name: "referto.pdf",
            path: "uploads/referto.pdf",
            data: Data("PDF".utf8).base64EncodedString(),
            type: "application/pdf",
            size: 3,
            masterKey: SymmetricKey(data: Data(repeating: 6, count: 32))
        )

        _ = try await source.changePin(currentPin: "1357", newPin: "2468", encryptedMasterKey: "v2:wrapped", salt: "AAECAwQFBgcICQoLDA0ODw==", credentials: creds, sessionCookie: cookie)
        _ = try await source.logout(credentials: creds, sessionCookie: cookie)
        _ = try await source.updateProfile(expectedVersion: "opaque-profile-version", displayName: "Dott.ssa Qax", ambulatoryName: "Centro Salute", archiveGeneration: "synthetic-generation", credentials: creds, sessionCookie: cookie)
        _ = try await source.createAmbulatory(payload: HomeBaseAmbulatoryCreatePayload(id: "amb-new", name: "Sede Nuova", type: "test"), credentials: creds, sessionCookie: cookie)
        _ = try await source.updateAmbulatory(id: "amb-new", payload: HomeBaseAmbulatoryUpdatePayload(expectedVersion: 1, name: "Sede Aggiornata", description: .null), credentials: creds, sessionCookie: cookie)
        _ = try await source.fetchScopedCheckups(dateFrom: fixtureDate, dateTo: fixtureDate, status: ["pending", "completed"], limit: 500, credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.fetchScopedEntries(type: "note", dateFrom: fixtureDate, dateTo: fixtureDate, limit: 100, credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.fetchPatients(credentials: creds, sessionCookie: cookie, ambulatoryId: nil, includeDiagnoses: true)
        _ = try await source.fetchServicePrescriptions(patientId: "patient-1", credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.createServicePrescription(payload: HomeBaseServicePrescriptionCreatePayload(patientId: "patient-1", prescribedAt: fixtureDate, serviceName: "Visita"), credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.updateServicePrescription(prescriptionId: "sp-1", payload: HomeBaseServicePrescriptionUpdatePayload(version: 1, status: "booked"), credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.fetchServicePrescriptionItems(patientId: "patient-1", prescriptionId: "sp-1", credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.createServicePrescriptionItem(payload: HomeBaseServicePrescriptionItemCreatePayload(prescriptionId: "sp-1", serviceName: "LDL"), credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.updateServicePrescriptionItem(itemId: "spi-1", payload: HomeBaseServicePrescriptionItemUpdatePayload(version: 1, matchStatus: "matched"), credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.fetchServiceCatalog(query: "ldl", code: "90.13.B", limit: 10, credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.fetchServiceCatalogCount(credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.fetchProstheticPrescriptions(patientId: "patient-1", credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.createProstheticPrescription(payload: HomeBaseProstheticPrescriptionCreatePayload(patientId: "patient-1", prescribedAt: fixtureDate, description: "Ausilio"), credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.updateProstheticPrescription(prescriptionId: "pp-1", payload: HomeBaseProstheticPrescriptionUpdatePayload(version: 1, status: "tested"), credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        let attachments = try await source.fetchAttachments(patientId: "patient-1", credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        let attachment = try await source.fetchAttachment(patientId: "patient-1", attachmentId: "attachment-1", credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.createAttachment(patientId: "patient-1", payload: attachmentPayload, credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        let draft = try await source.computeVisitDraft(input: HomeBaseVisitDraftInput(transcript: "S: quadro stabile"), credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        let aiRuntime = try await source.fetchAiRuntimeStatus(credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.fetchNetworkCapabilities(credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.fetchNetworkIdentity(credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.fetchNetworkNode(credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.fetchNetworkRevision(credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.fetchFseValidatePatient(patientId: "patient-1", credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
        _ = try await source.validateFseDocument(payload: HomeBaseFseDocumentValidationPayload(profile: "FSE_TEST", payload: .object(["id": .string("doc-1")])), credentials: creds, sessionCookie: cookie, ambulatoryId: nil)

        XCTAssertNotNil(attachments.first?.createdAt)
        XCTAssertEqual(attachment.data, "ENC:data:value")
        XCTAssertEqual(draft.safety.writesPerformed, [])
        XCTAssertEqual(aiRuntime.killSwitches.treatmentReasoning, .disabled)
        XCTAssertTrue(aiRuntime.surfaces.contains("treatment-reasoning"))
        XCTAssertEqual(aiRuntime.centralRuntime.accessMode, "status-only")
        XCTAssertFalse(aiRuntime.centralRuntime.executionAuthorized)
        XCTAssertEqual(aiRuntime.fabric.access, "status_only")
        XCTAssertEqual(aiRuntime.fabric.pairedExecution, "not_authorized")
        XCTAssertFalse(aiRuntime.fabric.egressGateOpen)
        XCTAssertEqual(aiRuntime.fabric.readinessNote, "available_unqualified")
        XCTAssertEqual(aiRuntime.fabric.fallback, "denied_by_contract")
        XCTAssertEqual(aiRuntime.fabric.venues.localProcess, "configured")
        XCTAssertEqual(aiRuntime.fabric.venues.homeBase, "host_configured")
        XCTAssertEqual(aiRuntime.fabric.venues.onDevice, "not_implemented")
        XCTAssertEqual(aiRuntime.fabric.venues.cloud, "egress_profile_closed")
        XCTAssertEqual(aiRuntime.fallbackPolicy, "ai-unavailable-no-automatic-fallback")

        XCTAssertEqual(requests, [
            "POST https://localhost:3443/api/auth/change-pin",
            "POST https://localhost:3443/api/auth/native/logout",
            "PUT https://localhost:3443/api/auth/profile",
            "POST https://localhost:3443/api/v1/network/ambulatories",
            "PUT https://localhost:3443/api/v1/network/ambulatories/amb-new",
            "GET https://localhost:3443/api/v1/network/checkups?dateFrom=2025-07-08T08:00:00Z&dateTo=2025-07-08T08:00:00Z&status=pending&status=completed&limit=500",
            "GET https://localhost:3443/api/v1/network/entries?type=note&dateFrom=2025-07-08T08:00:00Z&dateTo=2025-07-08T08:00:00Z&limit=100",
            "GET https://localhost:3443/api/v1/network/patients?include=diagnoses",
            "GET https://localhost:3443/api/v1/network/service-prescriptions?patientId=patient-1",
            "POST https://localhost:3443/api/v1/network/service-prescriptions",
            "PUT https://localhost:3443/api/v1/network/service-prescriptions/sp-1",
            "GET https://localhost:3443/api/v1/network/service-prescription-items?prescriptionId=sp-1&patientId=patient-1",
            "POST https://localhost:3443/api/v1/network/service-prescription-items",
            "PUT https://localhost:3443/api/v1/network/service-prescription-items/spi-1",
            "GET https://localhost:3443/api/v1/network/service-catalog?limit=10&q=ldl&code=90.13.B",
            "GET https://localhost:3443/api/v1/network/service-catalog?count=1",
            "GET https://localhost:3443/api/v1/network/prosthetic-prescriptions?patientId=patient-1",
            "POST https://localhost:3443/api/v1/network/prosthetic-prescriptions",
            "PUT https://localhost:3443/api/v1/network/prosthetic-prescriptions/pp-1",
            "GET https://localhost:3443/api/v1/network/patients/patient-1/attachments",
            "GET https://localhost:3443/api/v1/network/patients/patient-1/attachments/attachment-1",
            "POST https://localhost:3443/api/v1/network/patients/patient-1/attachments",
            "POST https://localhost:3443/api/v1/network/visit-draft",
            "GET https://localhost:3443/api/v1/network/ai-runtime",
            "GET https://localhost:3443/api/v1/network/capabilities",
            "GET https://localhost:3443/api/v1/network/identity",
            "GET https://localhost:3443/api/v1/network/node",
            "GET https://localhost:3443/api/v1/network/revision",
            "GET https://localhost:3443/api/v1/network/fse/validate-patient?patientId=patient-1",
            "POST https://localhost:3443/api/v1/network/fse/validate-document",
        ])
    }

    private var creds: HomeBasePairedCredentials {
        HomeBasePairedCredentials(clientId: "paired-client-1", clientToken: "paired-token-1")
    }

    private var cookie: String { "mediflow_session=session-123" }

    private var fixtureDate: Date { Date(timeIntervalSince1970: 1_751_961_600) }

    private func assertLogoutRequest(_ request: URLRequest) {
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.absoluteString, "https://localhost:3443/api/auth/native/logout")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Source-Surface"), "native")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), cookie)
        XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
        XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
        XCTAssertNil(request.value(forHTTPHeaderField: "Content-Type"))
        XCTAssertNil(request.httpBody)
        XCTAssertNil(request.httpBodyStream)
    }

    func testNativeConfigurationServicesUsePairedTransportAndExactCommand() async throws {
        let ids = ["patient_insight", "smart_import", "document_synthesis", "treatment_reasoning"]
        let object: [String: Any] = [
            "schemaVersion": "mediflow.function-preferences.v1", "revision": "sha256_" + String(repeating: "a", count: 64),
            "catalogRevision": "sha256_" + String(repeating: "b", count: 64), "check": "configuration_only", "apply": "denied",
            "presets": ["host_defaults", "all_off"],
            "functions": ids.map { ["id": $0, "enabled": false, "defaultModelOptionId": NSNull(), "defaultSource": "host_configuration", "bindingState": "unsupported", "options": []] as [String: Any] }
        ]
        let data = try JSONSerialization.data(withJSONObject: object)
        let client = makeClient { request in
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "synthetic-mac")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "synthetic-token")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "mediflow_session=synthetic-native")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Source-Surface"), "native")
            XCTAssertNil(request.url?.query)
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            if request.url?.path.hasSuffix("/preview") == true {
                XCTAssertEqual(request.httpMethod, "POST")
                let command = try self.requestObject(request)
                XCTAssertTrue(command["defaultModelOptionId"] is NSNull)
                XCTAssertNil(command["presetId"]); XCTAssertNil(command["provider"])
                return (response, try JSONSerialization.data(withJSONObject: ["schemaVersion": "mediflow.function-preferences-preview.v1", "command": command, "proposed": object, "writesPerformed": 0]))
            }
            XCTAssertEqual(request.url?.path, "/api/v1/network/ai/functions")
            return (response, data)
        }
        let credentials = HomeBasePairedCredentials(clientId: "synthetic-mac", clientToken: "synthetic-token")
        let cookie = "mediflow_session=synthetic-native"
        let snapshot = try await client.readNativeFunctionPreferences(credentials: credentials, sessionCookie: cookie)
        let command = NativeAIFunctionCommand(snapshot: snapshot, functionId: "patient_insight", enabled: false, defaultModelOptionId: nil)
        let preview = try await client.previewNativeFunctionPreferences(command, credentials: credentials, sessionCookie: cookie)
        XCTAssertEqual(preview.command, command)
        let applied = try await client.applyNativeFunctionPreferences(command, credentials: credentials, sessionCookie: cookie)
        XCTAssertEqual(applied, snapshot)
    }

    #if os(macOS)
    func testNativeOrdinaryPrepareKeepsPairedHeadersAndExactPassiveBody() async throws {
        let input = NativeOrdinaryPreparation(functionId: .patientInsight, patientId: "synthetic-patient",
            ambulatoryId: "synthetic-ambulatory", patientRevision: 1, input: .patientInsight)
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.url?.path, "/api/v1/network/ai/chatgpt/ordinary/prepare")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "synthetic-mac")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "synthetic-token")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "mediflow_session=synthetic-native; ambulatory_id=synthetic-ambulatory")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-MediFlow-Source-Surface"), "native")
            let body = try self.requestObject(request)
            XCTAssertEqual(Set(body.keys), Set(["functionId", "patientId", "ambulatoryId", "patientRevision", "input"]))
            // only the host selector crosses the native preparation ingress.
            XCTAssertEqual(body["input"] as? [String: String], ["selector": "current_patient_insight"])
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 202, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (response, try JSONSerialization.data(withJSONObject: NativeOrdinaryTestFixtures.response(.patientInsight, "needs_consent")))
        }
        let response = try await client.prepareNativeOrdinary(input,
            credentials: .init(clientId: "synthetic-mac", clientToken: "synthetic-token"), sessionCookie: "mediflow_session=synthetic-native")
        try response.validate(function: .patientInsight)
    }
    func testNativeOrdinaryCommandsUseExactRoutesAndNeverCarryCapabilities() async throws {
        for command in [NativeOrdinaryCommand.loginStart(attemptId: NativeOrdinaryTestFixtures.attempt),
                        .generate(attemptId: NativeOrdinaryTestFixtures.attempt, optionId: NativeOrdinaryTestFixtures.option,
                                  catalogRevision: NativeOrdinaryTestFixtures.revision), .cancel(attemptId: NativeOrdinaryTestFixtures.attempt)] {
            let client = makeClient { request in
                XCTAssertEqual(request.httpMethod, "POST")
                XCTAssertEqual(request.url?.path, "/api/v1/network/ai/chatgpt/ordinary/" + command.path)
                let body = try self.requestObject(request)
                XCTAssertEqual(body["attemptId"] as? String, NativeOrdinaryTestFixtures.attempt)
                XCTAssertNil(body["capability"]); XCTAssertNil(body["session"]); XCTAssertNil(body["provider"]); XCTAssertNil(body["apply"])
                let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                return (response, try JSONSerialization.data(withJSONObject: NativeOrdinaryTestFixtures.response(.patientInsight, "closed")))
            }
            _ = try await client.commandNativeOrdinary(command, credentials: .init(clientId: "synthetic-mac", clientToken: "synthetic-token"),
                sessionCookie: "mediflow_session=synthetic-native", ambulatoryId: "synthetic-ambulatory")
        }
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET"); XCTAssertEqual(request.url?.path, "/api/v1/network/ai/chatgpt/ordinary/status")
            XCTAssertNil(request.httpBody)
            return (HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!,
                Data(#"{"schema":"mediflow.chatgpt-ordinary-flow.v1","phase":"closed","cleanupConfirmed":true}"#.utf8))
        }
        _ = try await client.statusNativeOrdinary(credentials: .init(clientId: "synthetic-mac", clientToken: "synthetic-token"),
            sessionCookie: "mediflow_session=synthetic-native", ambulatoryId: "synthetic-ambulatory")
    }
    func testNativeOrdinaryFailureKeepsOnlyAllowlistedCode() async throws {
        let input = NativeOrdinaryPreparation(functionId: .patientInsight, patientId: "synthetic-patient",
            ambulatoryId: "synthetic-ambulatory", patientRevision: 1, input: .patientInsight)
        let client = makeClient { request in
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 503, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (response, Data(#"{"error":"host detail must not cross the boundary","code":"unqualified_boundary"}"#.utf8))
        }
        do {
            _ = try await client.prepareNativeOrdinary(input, credentials: .init(clientId: "synthetic-mac", clientToken: "synthetic-token"), sessionCookie: "mediflow_session=synthetic-native")
            XCTFail("expected bounded ordinary failure")
        } catch let failure as NativeOrdinaryServerFailure {
            XCTAssertEqual(failure, .init(status: 503, code: .unqualifiedBoundary))
        }
    }
    func testNativeOrdinaryPreparationFailureKeepsOnlyNewAllowlistedCode() async throws {
        let input = NativeOrdinaryPreparation(functionId: .patientInsight, patientId: "synthetic-patient",
            ambulatoryId: "synthetic-ambulatory", patientRevision: 1, input: .patientInsight)
        let client = makeClient { request in
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 503, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (response, Data(#"{"error":"host detail must not cross the boundary","code":"preparation_unavailable"}"#.utf8))
        }
        do {
            _ = try await client.prepareNativeOrdinary(input, credentials: .init(clientId: "synthetic-mac", clientToken: "synthetic-token"), sessionCookie: "mediflow_session=synthetic-native")
            XCTFail("expected bounded ordinary failure")
        } catch let failure as NativeOrdinaryServerFailure {
            XCTAssertEqual(failure, .init(status: 503, code: .preparationUnavailable))
        }
    }
    func testNativeReleaseDenialPreservesCodeAndSanitizesHostText() async throws {
        let input = NativeOrdinaryPreparation(functionId: .treatmentReasoning, patientId: "synthetic-patient",
            ambulatoryId: "synthetic-ambulatory", patientRevision: 1, input: .treatmentReasoning)
        let client = makeClient { request in
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 403, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (response, Data(#"{"error":"untrusted host text","code":"treatment_reasoning_unavailable_in_release"}"#.utf8))
        }
        let credentials = HomeBasePairedCredentials(clientId: "synthetic-mac", clientToken: "synthetic-token")
        do {
            _ = try await client.prepareNativeOrdinary(input, credentials: credentials, sessionCookie: "mediflow_session=synthetic-native")
            XCTFail("Expected release denial")
        } catch let failure as NativeOrdinaryServerFailure {
            XCTAssertEqual(failure, .init(status: 403, code: .treatmentReasoningUnavailableInRelease))
            XCTAssertEqual(failure.code.safeReason, "Non disponibile in questa versione")
        }
        do {
            _ = try await client.prepareNativeFabric(input, credentials: credentials, sessionCookie: "mediflow_session=synthetic-native")
            XCTFail("Expected release denial")
        } catch let failure as NativeFabricFailure {
            XCTAssertEqual(failure.status, 403)
            XCTAssertEqual(failure.code, .treatmentReasoningUnavailableInRelease)
            XCTAssertEqual(failure.code.message, "Non disponibile in questa versione")
        }
    }
    func testNativeOrdinaryFailureRejectsUnknownCodeAndHostText() async throws {
        let input = NativeOrdinaryPreparation(functionId: .patientInsight, patientId: "synthetic-patient",
            ambulatoryId: "synthetic-ambulatory", patientRevision: 1, input: .patientInsight)
        let client = makeClient { request in
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 503, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (response, Data(#"{"error":"host detail must not cross the boundary","code":"host_controlled_code"}"#.utf8))
        }
        do {
            _ = try await client.prepareNativeOrdinary(input, credentials: .init(clientId: "synthetic-mac", clientToken: "synthetic-token"), sessionCookie: "mediflow_session=synthetic-native")
            XCTFail("expected generic HTTP failure")
        } catch let error as HomeBaseClientError {
            XCTAssertEqual(error, .httpStatus(503, nil))
        }
    }
    #endif

    func testAccountProfileTransportReadsCurrentVersionAndEncodesNullableNamesWithoutId() async throws {
        var methods: [String] = []
        let client = makeClient { request in
            methods.append(request.httpMethod ?? "GET")
            XCTAssertEqual(request.url?.path, "/api/auth/profile")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), self.cookie)
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "paired-client-1")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "paired-token-1")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cache-Control"), "no-store")
            XCTAssertEqual(request.cachePolicy, .reloadIgnoringLocalAndRemoteCacheData)
            let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: nil)!
            if request.httpMethod == "GET" {
                return (response, Data(#"{"operation":"account-profile.read.v1","contractVersion":1,"userId":"synthetic-user","username":"synthetic","displayName":"Nome corrente","ambulatoryName":null,"profileVersion":"opaque-current","archiveGeneration":"generation-current"}"#.utf8))
            }
            let body = try self.requestObject(request)
            XCTAssertEqual(Set(body.keys), Set(["expectedVersion", "displayName", "ambulatoryName"]))
            XCTAssertEqual(body["expectedVersion"] as? String, "opaque-current")
            XCTAssertTrue(body["displayName"] is NSNull)
            XCTAssertTrue(body["ambulatoryName"] is NSNull)
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-archive-generation"), "generation-current")
            return (response, Data(#"{"userId":"synthetic-user","username":"synthetic","displayName":null,"ambulatoryName":null,"profileVersion":"opaque-next","archiveGeneration":"generation-current","changed":true}"#.utf8))
        }
        let current = try await client.fetchAccountProfile(credentials: creds, sessionCookie: cookie)
        XCTAssertEqual(current.profileVersion, "opaque-current")
        let updated = try await client.updateProfile(expectedVersion: current.profileVersion, displayName: nil,
            ambulatoryName: nil, archiveGeneration: current.archiveGeneration, credentials: creds, sessionCookie: cookie)
        XCTAssertEqual(updated.profileVersion, "opaque-next")
        XCTAssertEqual(methods, ["GET", "PUT"])
    }

    func testAccountProfileConflictAndArchiveReplacementHaveDistinctErrorsAndNoRetry() async throws {
        for prefix in ["", "/mediflow"] {
            for code in ["PROFILE_VERSION_CONFLICT", "ARCHIVE_REPLACED"] {
                for method in ["GET", "PUT"] {
                    var requests = 0
                    let client = makeClient(serverURL: "https://localhost:3443\(prefix)") { request in
                        requests += 1
                        XCTAssertEqual(request.url?.path, "\(prefix)/api/auth/profile")
                        XCTAssertEqual(request.httpMethod, method)
                        let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 409, httpVersion: nil, headerFields: nil)!
                        return (response, Data("""
                        {"code":"\(code)","userId":"synthetic-user","username":"synthetic","displayName":"Altro client","ambulatoryName":null,"profileVersion":"opaque-other","archiveGeneration":"generation-current"}
                        """.utf8))
                    }
                    do {
                        if method == "GET" {
                            _ = try await client.fetchAccountProfile(credentials: creds, sessionCookie: cookie)
                        } else {
                            _ = try await client.updateProfile(expectedVersion: "old", displayName: "Bozza", ambulatoryName: nil,
                                archiveGeneration: "generation-current", credentials: creds, sessionCookie: cookie)
                        }
                        XCTFail("Expected conflict")
                    } catch let error as HomeBaseClientError {
                        if code == "ARCHIVE_REPLACED" { XCTAssertEqual(error, .archiveReplaced) }
                        else if case .profileVersionConflict(let profile) = error { XCTAssertEqual(profile.displayName, "Altro client") }
                        else { XCTFail("Unexpected error: \(error)") }
                    }
                    XCTAssertEqual(requests, 1)
                }
            }
        }
    }

    func testOtherEndpointsDoNotMapAccountProfileConflictCodes() async throws {
        for prefix in ["", "/mediflow"] {
            for code in ["PROFILE_VERSION_CONFLICT", "ARCHIVE_REPLACED"] {
                var requests = 0
                let client = makeClient(serverURL: "https://localhost:3443\(prefix)") { request in
                    requests += 1
                    XCTAssertEqual(request.url?.path, "\(prefix)/api/v1/network/patients")
                    let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 409, httpVersion: nil, headerFields: nil)!
                    return (response, Data("{\"code\":\"\(code)\",\"error\":\"Synthetic rejection\"}".utf8))
                }
                do {
                    _ = try await client.fetchPatients(credentials: creds, sessionCookie: cookie, ambulatoryId: nil)
                    XCTFail("Expected HTTP rejection")
                } catch let error as HomeBaseClientError {
                    XCTAssertEqual(error, .httpStatus(409, "Synthetic rejection"))
                }
                XCTAssertEqual(requests, 1)
            }
        }
    }

    func testAccountProfileRejectsLegacyAcknowledgementAndWrongReadOperation() async throws {
        for payload in [#"{"success":true}"#, #"{"operation":"other","contractVersion":1,"userId":"u","username":"synthetic","displayName":null,"ambulatoryName":null,"profileVersion":"v","archiveGeneration":"g"}"#] {
            let client = makeClient { request in
                let response = HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (response, Data(payload.utf8))
            }
            do {
                _ = try await client.fetchAccountProfile(credentials: creds, sessionCookie: cookie)
                XCTFail("Expected contract failure")
            } catch let error as HomeBaseClientError { XCTAssertEqual(error, .contract) }
        }
    }

    private func makeClient(
        serverURL: String = "https://localhost:3443",
        handler: @escaping (URLRequest) throws -> (HTTPURLResponse, Data)
    ) -> HomeBasePatientsClient {
        MockHomeBaseURLProtocol.requestHandler = handler
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [MockHomeBaseURLProtocol.self]
        let session = URLSession(configuration: configuration)
        return HomeBasePatientsClient(
            configuration: HomeBaseConnectionConfiguration(serverURLString: serverURL),
            session: session
        )
    }

    private func requestObject(_ request: URLRequest) throws -> [String: Any] {
        let body = try readRequestBody(from: request)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
    }

    private func readRequestBody(from request: URLRequest) throws -> Data {
        if let httpBody = request.httpBody {
            return httpBody
        }

        guard let stream = request.httpBodyStream else {
            throw URLError(.badURL)
        }

        stream.open()
        defer { stream.close() }

        var data = Data()
        let bufferSize = 1024
        let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: bufferSize)
        defer { buffer.deallocate() }

        while stream.hasBytesAvailable {
            let read = stream.read(buffer, maxLength: bufferSize)
            if read < 0 {
                throw stream.streamError ?? URLError(.cannotDecodeRawData)
            }
            if read == 0 {
                break
            }
            data.append(buffer, count: read)
        }

        return data
    }
}

private final class MockHomeBaseURLProtocol: URLProtocol {
    static var requestHandler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool {
        true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        guard let handler = Self.requestHandler else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }

        do {
            let (response, data) = try handler(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}
