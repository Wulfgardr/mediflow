import CryptoKit
import Foundation
import SwiftUI
import XCTest
@testable import MediFlowCore
@testable import MediFlowAppleShared

@MainActor final class PairedObservationCreateTests: XCTestCase {
    private static let observedAt = Date(timeIntervalSince1970: 1_777_714_887.9)
    private static let saved = "Osservazione inviata al computer."
    private static let conflict = "Questo invio non ha aggiunto nulla e non conferma che la misura sia registrata. Aggiorna l’elenco e controlla prima di riscriverla."
    private static let uncertain = " La misura potrebbe essere già registrata: aggiorna l’elenco e controlla prima di riscriverla."
    private static let review = "Misura non inviata. Controlla l’elenco."
    private static let stored = """
        [{"id":"measure-1","patientId":"p1","codeSystem":"LOINC","code":"2345-7","display":"Glucosio","unitSystem":"UCUM",
          "unitCode":"mg/dL","value":"110","notes":null,"refLow":null,"refHigh":null,"refText":null,
          "observedAt":"2026-05-02T09:41:27.000Z","source":"manual","version":1,"createdAt":null,"updatedAt":null,
          "deletedAt":null,"deletionReason":null}]
        """
    private static let earlier = " Un invio precedente resta senza conferma: controlla l’elenco."

    func testManualMeasureSendsExactlyTheFormWithoutDocumentOrReferenceFields() async throws {
        let (model, wire) = try form(.server)
        model.newObservationDisplay = " Glucosio\n"
        model.newObservationCode = " 2345-7 "
        model.newObservationValue = " 6,1 "
        model.newObservationUnitCode = " mmol/L "
        model.newObservationNotes = " \n"
        await model.createObservationForSelectedPatient()
        var sent = try wire.onlyBody()
        sent.removeValue(forKey: "id")
        XCTAssertEqual(sent as? [String: String], [
            "codeSystem": "LOINC", "code": "2345-7", "display": "Glucosio", "unitSystem": "UCUM",
            "unitCode": "mmol/L", "value": "6,1", "observedAt": "2026-05-02T09:41:27Z", "source": "manual"
        ])
    }

    func testMeasureNotesLeaveTheAppSealed() async throws {
        let (model, wire) = try form(.server)
        model.newObservationNotes = "Nota inventata"
        await model.createObservationForSelectedPatient()
        let notes = try XCTUnwrap(wire.onlyBody()["notes"] as? String)
        XCTAssertTrue(notes.hasPrefix("ENC:"))
        XCTAssertEqual(PatientFieldCrypto.decryptStringField(notes, masterKey: OfflineCacheFixture.key), "Nota inventata")
    }

    func testCreationReceiptClosesTheFormAndReadsTheListOnce() async throws {
        let (model, wire) = try form(.server, list: Self.stored)
        await model.createObservationForSelectedPatient()
        let saved = try XCTUnwrap(model.observations.first)
        XCTAssertEqual([saved.id, saved.value, saved.unitCode, saved.source], ["measure-1", "110", "mg/dL", "manual"])
        XCTAssertEqual(saved.observedAt, Date(timeIntervalSince1970: 1_777_714_887))
        XCTAssertEqual(model.newObservationValue, "")
        XCTAssertEqual(model.statusMessage, "Osservazione inviata al computer.")
        XCTAssertNil(model.errorMessage)
        XCTAssertEqual(wire.calls, ["POST", "GET"])
    }

    func testRefusalShowsItsReasonAndKeepsTheForm() async throws {
        let reason = "Controlla il referto e inserisci il risultato a mano in Parametri."
        for status in [400, 403, 404, 413] {
            let (model, wire) = try form(.http(status, #"{"error":"\#(reason)"}"#))
            await model.createObservationForSelectedPatient()
            assertUnconfirmed(model, wire)
            XCTAssertEqual(model.errorMessage, HomeBaseClientError.httpStatus(status, reason).localizedDescription)
            XCTAssertTrue(model.errorMessage?.contains(reason) == true)
        }
    }

    func testLostOrUnreadableReplyIsNotShownAsSaved() async throws {
        let replies: [MeasureWire.Reply] = [.lost, .http(500, ""), .http(201, ""), .http(201, "{}"), .http(201, "<html></html>"),
                                            .http(201, #"{"version":1}"#), .http(201, #"{"id":"measure-1","version":"1"}"#)]
        for reply in replies {
            let (model, wire) = try form(reply)
            await model.createObservationForSelectedPatient()
            assertUnconfirmed(model, wire)
        }
    }

    func testReceiptWithoutTheCreatedVersionIsNotShownAsSaved() async throws {
        for reply in [#"{"id":"measure-1"}"#, #"{"id":"measure-1","version":null}"#, #"{"id":"measure-1","version":2}"#, #"{"id":"","version":1}"#] {
            let (model, wire) = try form(.http(201, reply))
            await model.createObservationForSelectedPatient()
            assertUnconfirmed(model, wire)
        }
        let (model, wire) = try form(.http(201, #"{"id":"another-measure","version":1}"#))
        await model.createObservationForSelectedPatient()
        assertUnconfirmed(model, wire)
    }

    func testSameMeasureIsResentWithTheSameIdentifierAndAChangedOneIsNot() async throws {
        let (model, wire) = try form(.lost, .lost, .lost, .http(409, #"{"error":"Conflict"}"#))
        model.newObservationNotes = "Nota inventata"
        await model.createObservationForSelectedPatient()
        await model.createObservationForSelectedPatient()
        model.newObservationValue = "111"
        await reviewThenSaveAsNew(model)
        model.newObservationValue = "110"
        await reviewThenSaveAsNew(model)
        let sent = try wire.sent.map { try XCTUnwrap(JSONSerialization.jsonObject(with: $0) as? [String: String]) }
        XCTAssertEqual(sent.count, 4)
        let ids = sent.map { $0["id"] }
        XCTAssertNotNil(ids[0])
        XCTAssertEqual([sent[1], sent[3]], [sent[0], sent[0]])
        XCTAssertNotEqual(ids[2], ids[0])
        XCTAssertEqual(model.newObservationValue, "110")
        XCTAssertEqual(model.errorMessage, Self.conflict)
        XCTAssertEqual(wire.calls, ["POST", "POST", "GET", "POST", "GET", "POST"])
    }

    func testAChangedMeasureAfterALostReceiptWaitsForTheDoctor() async throws {
        for first in [MeasureWire.Reply.storedButLost, .lost, .http(500, ""), .http(409, #"{"error":"Conflict"}"#)] {
            let (model, wire) = try form(first, .server, list: Self.stored)
            await model.createObservationForSelectedPatient()
            model.newObservationValue = "111"
            for _ in 1...2 { await model.createObservationForSelectedPatient() }
            XCTAssertEqual(wire.calls, ["POST", "GET", "GET"])
            XCTAssertEqual(model.newObservationValue, "111")
            XCTAssertEqual(model.observations.map(\.value), ["110"])
            XCTAssertEqual(model.statusMessage, Self.review)
            XCTAssertNil(model.errorMessage)
            XCTAssertNotNil(model.observationDecision)
            XCTAssertTrue(model.hasOpenProfile)
            await model.createObservationForSelectedPatient(asNew: true)
            XCTAssertEqual(wire.calls, ["POST", "GET", "GET", "POST", "GET"])
            XCTAssertEqual(try wire.content(1)["value"], "111")
            XCTAssertNotEqual(try wire.content(0)["id"], try wire.content(1)["id"])
            XCTAssertNil(model.observationDecision)
            XCTAssertEqual(model.newObservationValue, "")
        }
    }

    func testReturningToTheFirstMeasureAfterASecondLostReceiptWaitsForTheDoctor() async throws {
        let (model, wire) = try form(.lost, .storedButLost, .server)
        await model.createObservationForSelectedPatient()
        model.newObservationValue = "111"
        await reviewThenSaveAsNew(model)
        model.newObservationValue = "110"
        await model.createObservationForSelectedPatient()
        XCTAssertEqual(wire.statuses, [201])
        XCTAssertEqual(wire.calls, ["POST", "GET", "POST", "GET"])
        await model.createObservationForSelectedPatient(asNew: true)
        XCTAssertEqual(wire.statuses, [201, 201])
        XCTAssertEqual(try wire.content(2), try wire.content(0))
    }

    func testAConfirmedNewMeasureIsResentWithItsIdentifierWithoutAskingAgain() async throws {
        let (model, wire) = try form(.storedButLost, .lost, .server)
        await model.createObservationForSelectedPatient()
        model.newObservationValue = "111"
        await reviewThenSaveAsNew(model)
        await model.createObservationForSelectedPatient(asNew: true)
        XCTAssertEqual(wire.calls, ["POST", "GET", "POST"])
        await model.createObservationForSelectedPatient()
        XCTAssertEqual(try wire.content(2), try wire.content(1))
        XCTAssertEqual(wire.statuses, [201, 201])
    }

    func testTheDecisionHoldsOnlyForTheReviewedMeasure() async throws {
        let (model, wire) = try form(.storedButLost)
        await model.createObservationForSelectedPatient(asNew: true)
        XCTAssertEqual(wire.calls, [])
        await model.createObservationForSelectedPatient()
        model.newObservationValue = "111"
        await model.createObservationForSelectedPatient()
        model.newObservationValue = "112"
        XCTAssertNil(model.observationDecision)
        await model.createObservationForSelectedPatient(asNew: true)
        XCTAssertEqual(wire.calls, ["POST", "GET"])
    }

    func testAnUnreadListLeavesTheDraftAndNoDecision() async throws {
        for status in [500, 403, 401] {
            let (model, wire) = try form(.storedButLost, listStatus: status)
            await model.createObservationForSelectedPatient()
            model.newObservationValue = "111"
            await model.createObservationForSelectedPatient()
            XCTAssertNil(model.observationDecision)
            await model.createObservationForSelectedPatient(asNew: true)
            XCTAssertEqual(wire.calls, ["POST", "GET"])
            XCTAssertEqual(model.selectedPatient == nil, status == 401)
            guard status != 401 else { continue }
            XCTAssertEqual(model.newObservationValue, "111")
            XCTAssertTrue(try XCTUnwrap(model.errorMessage).hasPrefix("Misura non inviata, elenco non aggiornato: "))
        }
    }

    func testAfterAConflictTheSameMeasureIsSavedAgainOnlyByDecision() async throws {
        let (model, wire) = try form(.storedButLost, .server, .server)
        for _ in 1...3 { await model.createObservationForSelectedPatient() }
        XCTAssertEqual(wire.calls, ["POST", "POST", "GET"])
        XCTAssertEqual(wire.statuses, [201, 409])
        XCTAssertEqual(model.statusMessage, Self.review)
        await model.createObservationForSelectedPatient(asNew: true)
        XCTAssertEqual(wire.statuses, [201, 409, 201])
        XCTAssertNotEqual(try wire.content(2)["id"], try wire.content(0)["id"])
    }

    func testConflictAfterALostReceiptDoesNotProveTheMeasureIsSaved() async throws {
        let (model, wire) = try form(.storedButLost, .server)
        await model.createObservationForSelectedPatient()
        assertUnconfirmed(model, wire)
        XCTAssertTrue(try XCTUnwrap(model.errorMessage).hasSuffix(Self.uncertain))
        await model.createObservationForSelectedPatient()
        assertUnconfirmed(model, wire, calls: ["POST", "POST"])
        XCTAssertEqual(wire.statuses, [201, 409])
        XCTAssertEqual(try wire.content(0), try wire.content(1))
        XCTAssertEqual(model.errorMessage, Self.conflict)
    }

    func testConflictOnTheFirstSendIsNotShownAsSaved() async throws {
        for body in [#"{"error":"Conflict"}"#, ""] {
            let (model, wire) = try form(.http(409, body))
            await model.createObservationForSelectedPatient()
            assertUnconfirmed(model, wire)
            XCTAssertEqual(model.errorMessage, Self.conflict)
        }
    }

    func testUncertainOutcomeIsToldApartFromARefusalAndClearsAnOlderConfirmation() async throws {
        for reply in [MeasureWire.Reply.lost, .http(500, #"{"error":"Failed to create observation"}"#), .http(200, #"{"id":"x","version":1}"#),
                      .http(201, #"{"id":"another-measure","version":1}"#), .http(201, "")] {
            let (model, wire) = try form(.server, reply, .http(400, #"{"error":"Valore non valido"}"#))
            await model.createObservationForSelectedPatient()
            XCTAssertEqual(model.statusMessage, Self.saved)
            fill(model)
            await model.createObservationForSelectedPatient()
            assertUnconfirmed(model, wire, calls: ["POST", "GET", "POST"])
            XCTAssertNil(model.statusMessage)
            XCTAssertTrue(try XCTUnwrap(model.errorMessage).hasSuffix(Self.uncertain))
            await model.createObservationForSelectedPatient()
            XCTAssertEqual(model.errorMessage, "Valore non valido" + Self.earlier)
        }
    }

    func testSavingAChangedMeasureStillReportsTheEarlierUncertainSend() async throws {
        let (model, wire) = try form(.storedButLost, .server)
        await model.createObservationForSelectedPatient()
        model.newObservationValue = "111"
        await reviewThenSaveAsNew(model)
        XCTAssertEqual(wire.statuses, [201, 201])
        XCTAssertEqual(model.statusMessage, Self.saved + Self.earlier)
        XCTAssertNil(model.errorMessage)
    }

    func testResendingTheSameMeasureUntilItsReceiptLeavesNoDoubt() async throws {
        let (model, wire) = try form(.lost, .server)
        await model.createObservationForSelectedPatient()
        await model.createObservationForSelectedPatient()
        XCTAssertEqual(try wire.content(0), try wire.content(1))
        XCTAssertEqual(model.statusMessage, Self.saved)
        XCTAssertNil(model.errorMessage)
    }

    func testFailedRereadKeepsTheCertainConfirmation() async throws {
        for (status, list) in [(500, ""), (403, ""), (401, ""), (200, "{}")] {
            let (model, wire) = try form(.server, list: list, listStatus: status)
            await model.createObservationForSelectedPatient()
            XCTAssertEqual(wire.calls, ["POST", "GET"])
            XCTAssertEqual(model.newObservationValue, "")
            XCTAssertTrue(try XCTUnwrap(model.errorMessage).hasPrefix("Osservazione registrata sul computer, ma elenco non aggiornato: "))
            XCTAssertEqual(model.selectedPatient == nil, status == 401)
            if status != 401 { XCTAssertEqual(model.statusMessage, Self.saved) }
        }
    }

    func testLateReplyLeavesTheNewContextAlone() async throws {
        for reply in [MeasureWire.Reply.server, .http(409, #"{"error":"Conflict"}"#), .http(500, ""), .http(401, ""), .lost] {
            let started = expectation(description: "Invio trattenuto")
            let (model, wire) = try form(.held(started), .server)
            let sending = Task { await model.createObservationForSelectedPatient() }
            await fulfillment(of: [started], timeout: 3)
            model.ambulatoryId = "scope-b"
            model.configurePairedOnlineForTests(
                credentials: HomeBasePairedCredentials(clientId: "paired-fixture", clientToken: "paired-token-fixture"),
                sessionCookie: "sid=other", operatorId: "operator-fixture", masterKey: OfflineCacheFixture.key,
                patients: [OfflineCacheFixture.summary()], selectedPatient: OfflineCacheFixture.detail(notes: "Nota sintetica"),
                entries: [])
            fill(model)
            model.newObservationValue = "222"
            let message = model.statusMessage
            let failure = model.errorMessage
            wire.release(reply)
            await sending.value
            XCTAssertEqual(wire.calls, ["POST"])
            XCTAssertEqual(model.newObservationValue, "222")
            XCTAssertEqual(model.newObservationObservedAt, Self.observedAt)
            XCTAssertEqual(model.statusMessage, message)
            XCTAssertEqual(model.errorMessage, failure)
            XCTAssertEqual(model.selectedPatient?.id, "p1")
            await model.createObservationForSelectedPatient()
            XCTAssertEqual(model.statusMessage, Self.saved)
        }
    }

    func testTextTypedWhileSendingStaysInTheForm() async throws {
        let started = expectation(description: "Invio trattenuto")
        let (model, wire) = try form(.held(started))
        let sending = Task { await model.createObservationForSelectedPatient() }
        await fulfillment(of: [started], timeout: 3)
        model.newObservationValue = "111"
        wire.release(.server)
        await sending.value
        XCTAssertEqual(wire.calls, ["POST", "GET"])
        XCTAssertEqual(model.newObservationValue, "111")
        XCTAssertEqual(model.statusMessage, Self.saved + " Le modifiche successive sono ancora nel modulo.")
    }

    func testADocumentOpenedWhileSendingDoesNotAllowASecondMeasureWithoutADecision() async throws {
        let document = HomeBaseAttachmentSummary(id: "doc-1", patientId: "p1", name: "Documento inventato", type: "text/plain", size: 1,
            path: "", summarySnapshot: nil, parseEvidenceArtifactSnapshot: nil, ocrQueueState: nil, ocrQueueReason: nil,
            ocrQueueUpdatedAt: nil, ocrReplayArtifactSnapshot: nil, createdAt: nil)
        for reply in [MeasureWire.Reply.server, .storedButLost] {
            let started = expectation(description: "Invio trattenuto")
            let (model, wire) = try form(.held(started), .server)
            let sending = Task { await model.createObservationForSelectedPatient() }
            await fulfillment(of: [started], timeout: 3)
            await model.openAttachmentDetail(document)
            wire.release(reply)
            await sending.value
            XCTAssertEqual(model.newObservationValue, "110")
            model.newObservationValue = "111"
            await model.createObservationForSelectedPatient()
            XCTAssertEqual(wire.statuses, [201])
            XCTAssertNotNil(model.observationDecision)
        }
    }

    func testReturningToAConfirmedMeasureIsNotReportedAsUnconfirmed() async throws {
        let started = expectation(description: "Invio trattenuto")
        let (model, wire) = try form(.held(started), .server)
        let sending = Task { await model.createObservationForSelectedPatient() }
        await fulfillment(of: [started], timeout: 3)
        model.newObservationValue = "111"
        wire.release(.server)
        await sending.value
        model.newObservationValue = "110"
        await model.createObservationForSelectedPatient()
        XCTAssertNotEqual(model.errorMessage, Self.conflict)
    }

    func testADocumentOpenedWhileSendingStillTellsTheOutcome() async throws {
        let replies: [(MeasureWire.Reply, String?, String?)] = [
            (.server, Self.saved, nil), (.storedButLost, nil, Self.uncertain),
            (.http(409, #"{"error":"Conflict"}"#), nil, Self.conflict), (.http(400, #"{"error":"Valore non valido"}"#), nil, "Valore non valido")]
        for (reply, status, failure) in replies {
            let (model, wire) = try form(.server)
            try await send(model, wire, answeredWith: reply) { await model.openAttachmentDetail(Self.document) }
            XCTAssertEqual(model.selectedAttachmentDetail == nil, false)
            XCTAssertEqual(model.statusMessage, status)
            XCTAssertEqual(model.errorMessage == nil, failure == nil)
            if let failure { XCTAssertTrue(try XCTUnwrap(model.errorMessage).hasSuffix(failure)) }
            XCTAssertEqual(wire.calls, status == nil ? ["POST"] : ["POST", "GET"])
            XCTAssertEqual(model.newObservationValue, "110")
            XCTAssertFalse(model.isWorking)
        }
    }

    func testADocumentThatDoesNotOpenDoesNotHideTheReceipt() async throws {
        let (model, wire) = try form(documentStatus: 500)
        var failure: String?
        try await send(model, wire, answeredWith: .server) {
            await model.openAttachmentDetail(Self.document)
            failure = model.errorMessage
        }
        XCTAssertEqual(model.statusMessage, Self.saved)
        XCTAssertEqual(model.errorMessage, try Self.saved + " " + XCTUnwrap(failure))
    }

    func testAnExpiredSessionIsHonouredEvenAfterOpeningADocument() async throws {
        let (model, wire) = try form()
        try await send(model, wire, answeredWith: .http(401, "")) { await model.openAttachmentDetail(Self.document) }
        XCTAssertNil(model.selectedPatient)
        XCTAssertEqual(model.connectionState, .sessionExpired)
        XCTAssertEqual(model.newObservationValue, "")
    }

    func testAConfirmedMeasureIsNotSentAgainWithoutADecision() async throws {
        let duringSend: [(PairedPatientsWorkspaceModel) async -> Void] = [
            { await $0.openAttachmentDetail(Self.document) },
            { $0.newObservationValue = "111" },
            { $0.newObservationValue = "111"; await $0.openAttachmentDetail(Self.document); $0.newObservationValue = "110" }]
        for action in duringSend {
            let (model, wire) = try form(.server)
            try await send(model, wire, answeredWith: .server) { await action(model) }
            for value in ["111", "110"] { model.newObservationValue = value }
            for _ in 1...2 { await model.createObservationForSelectedPatient() }
            XCTAssertEqual(wire.statuses, [201])
            XCTAssertEqual(wire.calls, ["POST", "GET", "GET", "GET"])
            XCTAssertEqual(model.statusMessage, Self.alreadySaved)
            XCTAssertNil(model.errorMessage)
            XCTAssertEqual(model.newObservationValue, "110")
            XCTAssertNotNil(model.observationDecision)
            await model.createObservationForSelectedPatient(asNew: true)
            XCTAssertEqual(wire.statuses, [201, 201])
            var (first, second) = (try wire.content(0), try wire.content(1))
            XCTAssertNotEqual(first.removeValue(forKey: "id"), second.removeValue(forKey: "id"))
            XCTAssertEqual(first, second)
            XCTAssertEqual(model.statusMessage, Self.saved)
            XCTAssertEqual(model.newObservationValue, "")
        }
    }

    func testADecisionIsKeptWhenADocumentOpensWhileItIsSent() async throws {
        let (model, wire) = try form(.storedButLost)
        await model.createObservationForSelectedPatient()
        model.newObservationValue = "111"
        await model.createObservationForSelectedPatient()
        try await send(model, wire, asNew: true, answeredWith: .lost) { await model.openAttachmentDetail(Self.document) }
        XCTAssertTrue(try XCTUnwrap(model.errorMessage).hasSuffix(Self.uncertain))
        try await send(model, wire, answeredWith: .server) {}
        XCTAssertEqual(wire.calls, ["POST", "GET", "POST", "POST", "GET"])
        XCTAssertEqual(try wire.content(2), try wire.content(1))
        XCTAssertEqual(model.statusMessage, Self.saved + Self.earlier)
    }

    func testADocumentOpenedWhileTheListIsReadKeepsTheReview() async throws {
        let (model, wire) = try form(.storedButLost, list: Self.stored)
        await model.createObservationForSelectedPatient()
        model.newObservationValue = "111"
        let started = expectation(description: "Elenco trattenuto")
        wire.holdNextList(started)
        let reviewing = Task { await model.createObservationForSelectedPatient() }
        await fulfillment(of: [started], timeout: 3)
        await model.openAttachmentDetail(Self.document)
        wire.release(.http(200, Self.stored))
        await reviewing.value
        XCTAssertEqual(wire.calls, ["POST", "GET", "GET"])
        XCTAssertEqual(model.observations.map(\.value), ["110"])
        XCTAssertEqual(model.statusMessage, Self.review)
        XCTAssertNotNil(model.observationDecision)
    }

    func testAnUncertainMeasureRetypedAfterSavingAnotherWaitsUntilItIsDecided() async throws {
        for (first, retried) in [(MeasureWire.Reply.storedButLost, [409, 201]), (.lost, [201])] {
            let (model, wire) = try form(first, .server, .server, .server, .server)
            await model.createObservationForSelectedPatient()
            model.newObservationValue = "111"
            await reviewThenSaveAsNew(model)
            XCTAssertEqual(model.statusMessage, Self.saved + Self.earlier)
            XCTAssertEqual(model.newObservationValue, "")
            fill(model)
            let before = wire.statuses
            await model.createObservationForSelectedPatient()
            XCTAssertEqual(wire.statuses, before)
            XCTAssertNotNil(model.observationDecision)
            await model.createObservationForSelectedPatient(asNew: true)
            XCTAssertEqual(try wire.content(2), try wire.content(0))
            if retried.count == 2 {
                XCTAssertEqual(model.errorMessage, Self.conflict)
                await reviewThenSaveAsNew(model)
                XCTAssertNotEqual(try wire.content(3)["id"], try wire.content(0)["id"])
            }
            XCTAssertEqual(wire.statuses, before + retried)
            XCTAssertEqual(model.statusMessage, Self.saved + (retried.count == 2 ? Self.earlier : ""))
            fill(model)
            await model.createObservationForSelectedPatient()
            XCTAssertEqual(wire.statuses, before + retried + [201])
            XCTAssertEqual(model.statusMessage, Self.saved)
        }
    }

    func testOneDecisionInTheNextFormEndsTheEarlierDoubt() async throws {
        let (model, wire) = try form(.storedButLost, .server, .server, .server, .server)
        await model.createObservationForSelectedPatient()
        model.newObservationValue = "111"
        await reviewThenSaveAsNew(model)
        fill(model)
        model.newObservationValue = "112"
        await model.createObservationForSelectedPatient()
        XCTAssertEqual(wire.statuses, [201, 201])
        XCTAssertNotNil(model.observationDecision)
        await model.createObservationForSelectedPatient(asNew: true)
        XCTAssertEqual(model.statusMessage, Self.saved + Self.earlier)
        for value in ["113", "110"] {
            fill(model)
            model.newObservationValue = value
            await model.createObservationForSelectedPatient()
            XCTAssertEqual(model.statusMessage, Self.saved)
        }
        XCTAssertEqual(wire.statuses, [201, 201, 201, 201, 201])
    }

    func testSendsOfAnotherContextNeitherReportNorHoldBackTheNewOne() async throws {
        let changes: [(PairedPatientsWorkspaceModel) -> Void] = [
            { Self.connect($0, operatorId: "operator-b") }, { Self.connect($0, archive: "archive-b") },
            { Self.connect($0, cookie: "sid=other") }, { Self.connect($0, patientId: "p2") },
            { $0.ambulatoryId = "scope-b"; $0.ambulatoryId = "scope-a"; Self.connect($0) },
            { let server = $0.serverURL; $0.serverURL = server + "/"; $0.serverURL = server; Self.connect($0) },
            { _ = $0.lockForOfflineVisits(); Self.connect($0) }]
        for (index, change) in changes.enumerated() {
            for reply in [MeasureWire.Reply.server, .storedButLost, .http(401, "")] {
                let (model, wire) = try form()
                try await send(model, wire, answeredWith: reply) {
                    await model.openAttachmentDetail(Self.document)
                    change(model)
                    fill(model)
                }
                XCTAssertNil(model.statusMessage.flatMap { $0.hasPrefix(Self.saved) ? $0 : nil }, "\(index)")
                XCTAssertNil(model.errorMessage, "\(index)")
                XCTAssertNotNil(model.selectedPatient, "\(index)")
                XCTAssertEqual(wire.calls, ["POST"], "\(index)")
                XCTAssertNil(model.observationDecision, "\(index)")
            }
        }
        for change in changes.prefix(2) {
            let (model, wire) = try form(.storedButLost, .server)
            await model.createObservationForSelectedPatient()
            model.newObservationValue = "111"
            await model.createObservationForSelectedPatient()
            XCTAssertNotNil(model.observationDecision)
            change(model)
            XCTAssertNil(model.observationDecision)
            await model.createObservationForSelectedPatient()
            XCTAssertEqual(wire.statuses, [201, 201])
            XCTAssertEqual(model.statusMessage, Self.saved)
        }
    }

    func testEachOutcomeTellsItsOwnNoticeBeforeTheDecision() async throws {
        let conflict = MeasureWire.Reply.http(409, #"{"error":"Conflict"}"#)
        let cases: [(MeasureWire.Reply, String, PairedPatientsWorkspaceModel.ObservationDecision)] = [
            (.server, "110", .confirmed), (.server, "111", .confirmed),
            (.lost, "111", .uncertain), (.storedButLost, "111", .uncertain),
            (conflict, "110", .conflict), (conflict, "111", .conflict)]
        for (reply, value, expected) in cases {
            let (model, wire) = try form(.server)
            try await send(model, wire, answeredWith: reply) { await model.openAttachmentDetail(Self.document) }
            XCTAssertNil(model.observationDecision)
            model.newObservationValue = value
            await model.createObservationForSelectedPatient()
            XCTAssertEqual(model.observationDecision, expected, value)
            XCTAssertEqual(model.statusMessage, expected == .confirmed && value == "110" ? Self.alreadySaved : Self.review)
        }
        XCTAssertEqual(PairedPatientsWorkspaceModel.ObservationDecision.uncertain.notice,
                       "Un invio precedente non è stato confermato. Se la misura è già in elenco, correggila lì.")
        XCTAssertEqual(PairedPatientsWorkspaceModel.ObservationDecision.conflict.notice,
                       "Un invio precedente non ha aggiunto nulla: la misura potrebbe essere già registrata. Se è in elenco, correggila lì.")
        XCTAssertEqual(PairedPatientsWorkspaceModel.ObservationDecision.confirmed.notice,
                       "La misura inviata prima è già registrata. Per correggerla, modificala nell’elenco.")
    }

    func testAnUnconfirmedSendOutweighsAConflictAndAConfirmedOne() async throws {
        let (model, wire) = try form(.lost)
        await model.createObservationForSelectedPatient()
        for (value, reply) in [("111", MeasureWire.Reply.server), ("112", .http(409, ""))] {
            model.newObservationValue = value
            await model.createObservationForSelectedPatient()
            XCTAssertEqual(model.observationDecision, .uncertain)
            try await send(model, wire, asNew: true, answeredWith: reply) { await model.openAttachmentDetail(Self.document) }
        }
        for (value, expected) in [("113", PairedPatientsWorkspaceModel.ObservationDecision.uncertain), ("111", .confirmed)] {
            model.newObservationValue = value
            await model.createObservationForSelectedPatient()
            XCTAssertEqual(model.observationDecision, expected)
        }
    }

    func testADocumentOpenedAfterTheOutcomeNeverHidesItNorFreesTheResend() async throws {
        let replies: [(MeasureWire.Reply, String?)] = [
            (.server, nil), (.storedButLost, Self.uncertain), (.http(409, ""), Self.conflict), (.http(400, #"{"error":"Valore non valido"}"#), "Valore non valido")]
        for documentStatus in [500, 403, 404] {
            for (reply, failure) in replies {
                let (model, wire) = try form(reply, .server, documentStatus: documentStatus)
                await model.createObservationForSelectedPatient()
                let outcome = try XCTUnwrap(failure == nil ? model.statusMessage : model.errorMessage)
                XCTAssertTrue(outcome.hasSuffix(failure ?? Self.saved))
                let (plain, _) = try form(documentStatus: documentStatus)
                await plain.openAttachmentDetail(Self.document)
                let alone = try XCTUnwrap(plain.errorMessage)
                for _ in 1...2 {
                    await model.openAttachmentDetail(Self.document)
                    XCTAssertEqual(model.errorMessage, outcome + " " + alone)
                }
                model.prepareAttachmentShareFile()
                XCTAssertEqual(model.errorMessage, outcome + " " + alone)
                guard case .storedButLost = reply else { continue }
                model.newObservationValue = "111"
                await model.createObservationForSelectedPatient()
                XCTAssertEqual(wire.statuses, [201])
                XCTAssertEqual(model.observationDecision, .uncertain)
                XCTAssertNil(model.errorMessage)
                await model.openAttachmentDetail(Self.document)
                XCTAssertEqual(model.errorMessage, Self.review + " " + alone)
                XCTAssertEqual(model.observationDecision, .uncertain)
            }
        }
    }

    func testADocumentThatOpensAfterTheOutcomeLeavesItInView() async throws {
        for (reply, failed) in [(MeasureWire.Reply.server, false), (.storedButLost, true), (.http(409, ""), true)] {
            let (model, _) = try form(reply)
            await model.createObservationForSelectedPatient()
            let (status, failure) = (model.statusMessage, model.errorMessage)
            XCTAssertEqual(failure != nil, failed)
            await model.openAttachmentDetail(Self.document)
            XCTAssertNotNil(model.selectedAttachmentDetail)
            XCTAssertEqual(model.statusMessage, status)
            XCTAssertEqual(model.errorMessage, failure)
            model.prepareAttachmentShareFile()
            let outcome = try XCTUnwrap(failure ?? status)
            XCTAssertEqual(model.errorMessage, outcome + " Condivisione non disponibile: il documento decifrato non è leggibile.")
            await model.openAttachmentDetail(Self.document)
            XCTAssertEqual(model.errorMessage, failure)
        }
    }

    func testAFailedDocumentAndAFailedSendAreBothTold() async throws {
        let (model, wire) = try form(documentStatus: 500)
        var failure: String?
        try await send(model, wire, answeredWith: .http(409, "")) {
            await model.openAttachmentDetail(Self.document)
            failure = model.errorMessage
        }
        XCTAssertEqual(model.errorMessage, try Self.conflict + " " + XCTUnwrap(failure))
    }

    func testADocumentErrorStandsAloneOnceTheOutcomeIsNoLongerInView() async throws {
        let (plain, _) = try form(documentStatus: 500)
        await plain.openAttachmentDetail(Self.document)
        let alone = try XCTUnwrap(plain.errorMessage)
        let changes: [(PairedPatientsWorkspaceModel) async -> Void] = [
            { await $0.loadSelectedPatientObservations() }, { Self.connect($0, operatorId: "operator-b") },
            { Self.connect($0, archive: "archive-b") }, { Self.connect($0, cookie: "sid=other") }]
        for (index, change) in changes.enumerated() {
            for reply in [MeasureWire.Reply.server, .storedButLost] {
                let (model, _) = try form(reply, documentStatus: 500)
                await model.createObservationForSelectedPatient()
                await change(model)
                await model.openAttachmentDetail(Self.document)
                XCTAssertEqual(model.errorMessage, alone, "\(index)")
            }
        }
    }

    func testADecisionEndsWithTheReceiptOrWithItsContext() async throws {
        let endings: [(PairedPatientsWorkspaceModel) async -> Void] = [
            { await $0.createObservationForSelectedPatient(asNew: true) },
            { $0.newObservationValue = "110"; await $0.createObservationForSelectedPatient() }] + Self.contextChanges.map { change in { change($0) } }
        for (index, end) in endings.enumerated() {
            let (model, wire) = try form(.lost, .server, .server)
            await model.createObservationForSelectedPatient()
            model.newObservationValue = "111"
            await model.createObservationForSelectedPatient()
            XCTAssertEqual(model.observationDecision, .uncertain, "\(index)")
            await end(model)
            XCTAssertNil(model.observationDecision, "\(index)")
            let sent = wire.sent.count
            fill(model)
            model.newObservationValue = "111"
            XCTAssertNil(model.observationDecision, "\(index)")
            await model.createObservationForSelectedPatient(asNew: true)
            XCTAssertEqual(wire.sent.count, sent, "\(index)")
            guard model.selectedPatient?.id == "p1", index != 0 else { continue }
            await model.createObservationForSelectedPatient()
            XCTAssertNil(model.observationDecision, "\(index)")
            XCTAssertEqual(wire.sent.count, sent + 1, "\(index)")
            XCTAssertEqual(model.statusMessage, Self.saved, "\(index)")
        }
    }

    func testReopeningTheFormAsksOnlyWhileAnEarlierSendIsInDoubt() async throws {
        for value in ["110", "112"] {
            let (confirmed, calm) = try form(.server, .server)
            await confirmed.createObservationForSelectedPatient()
            fill(confirmed)
            confirmed.newObservationValue = value
            await confirmed.createObservationForSelectedPatient()
            XCTAssertEqual(calm.statuses, [201, 201])
            XCTAssertNil(confirmed.observationDecision)
            XCTAssertNotEqual(try calm.content(0)["id"], try calm.content(1)["id"])
            for (reply, expected) in [(MeasureWire.Reply.storedButLost, PairedPatientsWorkspaceModel.ObservationDecision.uncertain),
                                      (.http(409, ""), .conflict)] {
                let (model, wire) = try form(reply, .server)
                await model.createObservationForSelectedPatient()
                model.newObservationValue = "111"
                await reviewThenSaveAsNew(model)
                XCTAssertEqual(model.statusMessage, Self.saved + Self.earlier)
                fill(model)
                model.newObservationValue = value
                XCTAssertNil(model.observationDecision)
                await model.createObservationForSelectedPatient()
                XCTAssertEqual(model.observationDecision, expected)
                XCTAssertEqual(wire.sent.count, 2)
            }
        }
    }

    private static let contextChanges: [(PairedPatientsWorkspaceModel) -> Void] = [
        { connect($0, operatorId: "operator-b") }, { connect($0, archive: "archive-b") },
        { connect($0, patientId: "p2") }, { $0.ambulatoryId = "scope-b"; connect($0) }]

    private static let returns: [(PairedPatientsWorkspaceModel) -> Void] = [
        { connect($0, patientId: "p2"); connect($0) }, { connect($0, cookie: "sid=other") },
        { _ = $0.lockForOfflineVisits(); connect($0, cookie: "sid=later") },
        { $0.serverURL = $0.serverURL.hasSuffix("/") ? String($0.serverURL.dropLast()) : $0.serverURL + "/"; connect($0) }]

    func testTheFormShowsTheReasonAndItsButtonSavesTheNewMeasure() async throws {
        let replies: [(MeasureWire.Reply, PairedPatientsWorkspaceModel.ObservationDecision)] = [
            (.server, .confirmed), (.storedButLost, .uncertain), (.http(409, ""), .conflict)]
        for (reply, decision) in replies {
            let (model, wire) = try form(.server)
            XCTAssertEqual(try texts(model), [])
            try await send(model, wire, answeredWith: reply) { await model.openAttachmentDetail(Self.document) }
            XCTAssertEqual(try texts(model), [])
            model.newObservationValue = "111"
            await model.createObservationForSelectedPatient()
            XCTAssertEqual(try texts(model).filter { $0.contains(" ") }, [decision.notice, "Salva come nuova misura"])
            let sent = wire.sent.count
            let press = try XCTUnwrap(parts(of: notice(in: model).body, (@MainActor () -> Void).self).first)
            press()
            for _ in 1...300 where model.statusMessage?.hasPrefix(Self.saved) != true || model.isWorking {
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            XCTAssertEqual(wire.sent.count, sent + 1)
            XCTAssertEqual(try wire.content(sent)["value"], "111")
            XCTAssertEqual(try texts(model), [])
        }
    }

    func testAnUnresolvedSendComesBackWithItsPatient() async throws {
        let replies: [(MeasureWire.Reply, PairedPatientsWorkspaceModel.ObservationDecision)] = [
            (.storedButLost, .uncertain), (.lost, .uncertain), (.http(409, ""), .conflict)]
        for (index, leaveAndReturn) in Self.returns.enumerated() {
            for (reply, decision) in replies {
                let (harness, wire) = try bench([reply, .server])
                let model = harness.model
                await model.createObservationForSelectedPatient()
                XCTAssertNil(model.restoredObservationDecision)
                leaveAndReturn(model)
                XCTAssertEqual(model.restoredObservationDecision, decision, "\(index)")
                XCTAssertNil(model.observationDecision)
                XCTAssertEqual(try texts(model).filter { $0.contains(" ") }, [decision.notice])
                fill(model)
                await model.createObservationForSelectedPatient(asNew: true)
                XCTAssertEqual(wire.calls, ["POST"], "\(index)")
                await model.createObservationForSelectedPatient()
                XCTAssertEqual(wire.calls, ["POST", "GET"], "\(index)")
                XCTAssertEqual(model.observationDecision, decision, "\(index)")
                XCTAssertEqual(model.statusMessage, Self.review)
                XCTAssertEqual(try texts(model).filter { $0.contains(" ") }, [decision.notice, "Salva come nuova misura"])
                await model.createObservationForSelectedPatient(asNew: true)
                XCTAssertEqual(wire.sent.count, 2)
                if decision == .uncertain {
                    XCTAssertEqual(try wire.content(1), try wire.content(0))
                } else {
                    XCTAssertNotEqual(try wire.content(1)["id"], try wire.content(0)["id"])
                }
                if case .storedButLost = reply {
                    XCTAssertEqual(wire.statuses, [201, 409])
                    XCTAssertEqual(model.errorMessage, Self.conflict)
                    leaveAndReturn(model)
                    XCTAssertEqual(model.restoredObservationDecision, .conflict)
                } else {
                    XCTAssertEqual(wire.statuses, [201])
                    XCTAssertEqual(try sealedFiles(harness), [])
                    leaveAndReturn(model)
                    XCTAssertNil(model.restoredObservationDecision)
                }
            }
        }
    }

    func testAnUnresolvedSendSurvivesClosingTheAppWithoutReadableTraces() async throws {
        for reply in [MeasureWire.Reply.lost, .http(409, "")] {
            let (harness, wire) = try bench([reply, .server])
            Self.connect(harness.model, patientId: "synthetic-patient")
            fill(harness.model)
            harness.model.newObservationValue = "123456,75"
            harness.model.newObservationNotes = "Nota inventata"
            await harness.model.createObservationForSelectedPatient()
            try harness.cache.clear()

            let file = try XCTUnwrap(sealedFiles(harness).first)
            XCTAssertEqual(try sealedFiles(harness).count, 1)
            let bytes = try Data(contentsOf: file)
            for secret in ["synthetic-patient", "operator-fixture", "scope-a", "archive-a", "paired-fixture", "paired-token-fixture",
                           "123456,75", "2345-7", "Glucosio", "mg/dL", "Nota inventata", "uncertain", "conflict", try XCTUnwrap(wire.content(0)["id"])] {
                XCTAssertNil(bytes.range(of: Data(secret.utf8)), secret)
                XCTAssertFalse(file.lastPathComponent.contains(secret), secret)
            }
            let folder = file.deletingLastPathComponent()
            for (url, mode) in [(file, 0o600), (folder, 0o700)] {
                XCTAssertEqual(try FileManager.default.attributesOfItem(atPath: url.path)[.posixPermissions] as? Int, mode)
                XCTAssertEqual(try url.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
            }

            let reopened = reopen(harness, cookie: "sid=next", patientId: "synthetic-patient")
            XCTAssertNotNil(reopened.restoredObservationDecision)
            XCTAssertEqual(reopened.newObservationValue, "")
            fill(reopened)
            reopened.newObservationValue = "123456,75"
            reopened.newObservationNotes = "Nota inventata"
            await reopened.createObservationForSelectedPatient()
            XCTAssertEqual(wire.calls, ["POST", "GET"])
            await reopened.createObservationForSelectedPatient(asNew: true)
            XCTAssertEqual(wire.statuses, [201])
            if case .lost = reply { XCTAssertEqual(try wire.content(1), try wire.content(0)) }
            XCTAssertEqual(reopened.statusMessage, Self.saved + (try wire.content(1)["id"] == wire.content(0)["id"] ? "" : Self.earlier))
            XCTAssertEqual(try sealedFiles(harness), [])
            XCTAssertNil(reopen(harness, patientId: "synthetic-patient").restoredObservationDecision)
        }
    }

    func testSigningInAndOpeningTheChartsAgainBringsTheDoubtBack() async throws {
        let (harness, wire) = try bench([.storedButLost, .server])
        let salt = Data(repeating: 5, count: 16)
        let wrapped = try XCTUnwrap(CryptoService.wrapMasterKeyVersioned(OfflineCacheFixture.key, pin: LockReadFixture.pin, salt: salt, version: 1))
        let login = try JSONSerialization.data(withJSONObject: ["success": true, "id": "operator-fixture", "archiveGeneration": "archive-a",
            "encryptedMasterKey": wrapped, "salt": salt.base64EncodedString()])
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        let people = try encoder.encode(["p1", "p2"].map { OfflineCacheFixture.summary(id: $0) })
        let other = try encoder.encode(OfflineCacheFixture.detail(id: "p2"))
        let second = LockReadFixture.patients + "/p2"
        harness.transport.intercept = {
            switch $0.route {
            case "/api/auth/native/login": $0.respond(data: login, status: 200)
            case LockReadFixture.patients: $0.respond(data: people, status: 200)
            case second: $0.respond(data: other, status: 200)
            case let route where route.hasPrefix(second): $0.respond(data: Data("[]".utf8), status: 200)
            default: return wire.answer($0)
            }
            return true
        }
        await harness.model.createObservationForSelectedPatient()
        let model = reopen(harness, connected: false)
        model.pairedClientId = "paired-fixture"
        model.pairedClientToken = "paired-token-fixture"
        for _ in 1...2 {
            model.password = LockReadFixture.pin
            await model.login()
            await model.loadPatients()
            await model.loadPatient(OfflineCacheFixture.summary(id: "p2"))
            XCTAssertEqual(model.selectedPatient?.id, "p2")
            XCTAssertNil(model.restoredObservationDecision)
            await model.loadPatient(OfflineCacheFixture.summary())
            XCTAssertEqual(model.selectedPatient?.id, "p1")
            XCTAssertEqual(model.restoredObservationDecision, .uncertain)
            await model.lockSessionNow()
            XCTAssertNil(model.restoredObservationDecision)
        }
        XCTAssertEqual(wire.sent.count, 1)
    }

    func testAnIdenticalMeasureInTheListNeitherSettlesADoubtNorRaisesOne() async throws {
        let (calm, calmWire) = try form(.server, list: Self.stored)
        await calm.loadSelectedPatientObservations()
        XCTAssertEqual(calm.observations.map(\.value), ["110"])
        await calm.createObservationForSelectedPatient()
        XCTAssertEqual(calmWire.statuses, [201])
        XCTAssertEqual(calm.statusMessage, Self.saved)

        for (reply, decision) in [(MeasureWire.Reply.lost, PairedPatientsWorkspaceModel.ObservationDecision.uncertain), (.http(409, ""), .conflict)] {
            let (harness, wire) = try bench([reply, .server], list: Self.stored)
            await harness.model.createObservationForSelectedPatient()
            let model = reopen(harness)
            await model.loadSelectedPatientObservations()
            XCTAssertEqual(model.restoredObservationDecision, decision)
            fill(model)
            for _ in 1...2 { await model.createObservationForSelectedPatient() }
            XCTAssertEqual(model.observations.map(\.value), ["110"])
            XCTAssertEqual(model.observationDecision, decision)
            XCTAssertEqual(wire.sent.count, 1)
            XCTAssertEqual(reopen(harness).restoredObservationDecision, decision)
            XCTAssertEqual(try sealedFiles(harness).count, 1)
        }
    }

    func testAStoredDoubtStaysInItsOwnContext() async throws {
        let others: [(PairedPatientsWorkspaceModel) -> Void] = [
            { Self.connect($0, operatorId: "operator-b") }, { Self.connect($0, archive: "archive-b") }, { Self.connect($0, patientId: "p2") },
            { $0.ambulatoryId = "scope-b"; Self.connect($0) }, { $0.ambulatoryId = ""; Self.connect($0) },
            { $0.serverURL = "https://127.0.0.1/other"; Self.connect($0) },
            { $0.tlsPin = String(repeating: "b", count: 64); Self.connect($0) },
            { Self.connect($0, client: "paired-other") }, { Self.connect($0, token: "other-token") },
            { Self.connect($0, key: SymmetricKey(data: Data(repeating: 8, count: 32))) }]
        for (index, change) in others.enumerated() {
            for reopens in [false, true] {
                let (harness, wire) = try bench([.storedButLost, .server])
                await harness.model.createObservationForSelectedPatient()
                let model = reopens ? reopen(harness) : harness.model
                change(model)
                XCTAssertNil(model.restoredObservationDecision, "\(index)")
                fill(model)
                await model.createObservationForSelectedPatient()
                XCTAssertEqual(wire.calls, ["POST", "POST", "GET"], "\(index)")
                XCTAssertEqual(wire.statuses, [201, 201], "\(index)")
                XCTAssertEqual(model.statusMessage, Self.saved, "\(index)")
                XCTAssertEqual(reopen(harness).restoredObservationDecision, .uncertain, "\(index)")
            }
        }
    }

    func testAnUnreadableStoredSendHoldsTheFirstSendUntilItIsDecided() async throws {
        let damages: [(URL) throws -> Void] = [
            { try Data("danneggiato".utf8).write(to: $0) }, { try Data().write(to: $0) },
            { var bytes = try Data(contentsOf: $0); bytes[bytes.count - 1] ^= 1; try bytes.write(to: $0) },
            { try AES.GCM.seal(Data("{}".utf8), using: OfflineCacheFixture.key, authenticating: Data($0.lastPathComponent.utf8)).combined?.write(to: $0) }]
        for (index, damage) in damages.enumerated() {
            for (reply, remains) in [(MeasureWire.Reply.server, false), (.lost, true), (.http(400, ""), true)] {
                let (harness, wire) = try bench([.storedButLost, reply])
                await harness.model.createObservationForSelectedPatient()
                try damage(XCTUnwrap(sealedFiles(harness).first))
                let model = reopen(harness)
                XCTAssertEqual(model.restoredObservationDecision, .uncertain, "\(index)")
                fill(model)
                for _ in 1...2 { await model.createObservationForSelectedPatient() }
                XCTAssertEqual(wire.calls, ["POST", "GET", "GET"], "\(index)")
                XCTAssertEqual(model.observationDecision, .uncertain, "\(index)")
                await model.createObservationForSelectedPatient(asNew: true)
                XCTAssertEqual(wire.sent.count, 2, "\(index)")
                XCTAssertNotEqual(try wire.content(1)["id"], try wire.content(0)["id"], "\(index)")
                XCTAssertEqual(try sealedFiles(harness).isEmpty, !remains, "\(index)")
                XCTAssertEqual(reopen(harness).restoredObservationDecision, remains ? .uncertain : nil, "\(index)")
            }
        }
    }

    func testAStoredSendMovedToAnotherPatientIsNotRead() async throws {
        let (harness, _) = try bench([.lost, .http(409, "")])
        await harness.model.createObservationForSelectedPatient()
        let first = try XCTUnwrap(sealedFiles(harness).first)
        Self.connect(harness.model, patientId: "p2")
        fill(harness.model)
        await harness.model.createObservationForSelectedPatient()
        let second = try XCTUnwrap(sealedFiles(harness).first { $0 != first })
        XCTAssertEqual(reopen(harness).restoredObservationDecision, .uncertain)
        try Data(contentsOf: second).write(to: first)
        let model = reopen(harness)
        XCTAssertEqual(model.restoredObservationDecision, .uncertain)
    }

    func testAMeasureThatCannotBeNotedOnTheDeviceIsNotSent() async throws {
        let (harness, wire) = try bench([.server])
        let folder = harness.cache.cacheDirectory.appendingPathComponent("ObservationSends", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: folder.path)
        let model = harness.model
        let locked = "Cifratura non disponibile: riaccedi con il PIN operatore prima di salvare."
        let changes: [(() -> Void, String)] = [
            ({ }, Self.notNoted), ({ Self.connect(model, key: nil) }, locked),
            ({ Self.connect(model, operatorId: nil) }, Self.notNoted), ({ Self.connect(model, archive: nil) }, Self.notNoted)]
        for (change, message) in changes {
            change()
            fill(model)
            await model.createObservationForSelectedPatient()
            XCTAssertEqual(wire.calls, [])
            XCTAssertEqual(model.errorMessage, message)
            XCTAssertNil(model.statusMessage)
            XCTAssertEqual(model.newObservationValue, "110")
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path)
        }
        Self.connect(model)
        await model.createObservationForSelectedPatient()
        XCTAssertEqual(wire.calls, ["POST", "GET"])
        XCTAssertEqual(model.statusMessage, Self.saved)
    }

    func testARefusalBeforeWritingLeavesOnlyTheEarlierDoubt() async throws {
        for status in [400, 401, 403, 404, 413, 422] {
            let refusal = MeasureWire.Reply.http(status, "")
            let (harness, _) = try bench([refusal])
            await harness.model.createObservationForSelectedPatient()
            XCTAssertEqual(try sealedFiles(harness), [], "\(status)")
            XCTAssertNil(reopen(harness).restoredObservationDecision, "\(status)")
            let (doubtful, _) = try bench([.lost, refusal])
            for _ in 1...2 { await doubtful.model.createObservationForSelectedPatient() }
            XCTAssertEqual(reopen(doubtful).restoredObservationDecision, .uncertain, "\(status)")
        }
    }

    func testTheSendIsNotedBeforeItLeavesAndALateReplyDoesNotSettleIt() async throws {
        let replies: [MeasureWire.Reply] = [.server, .http(409, ""), .http(400, ""), .http(401, ""), .lost]
        for (index, leave) in (Self.contextChanges + Self.returns).enumerated() {
            for reply in replies {
                let (harness, wire) = try bench([])
                let model = harness.model
                try await send(model, wire, answeredWith: reply) {
                    XCTAssertEqual(reopen(harness).restoredObservationDecision, .uncertain)
                    leave(model)
                }
                XCTAssertEqual(wire.calls, ["POST"], "\(index)")
                XCTAssertNil(model.errorMessage, "\(index)")
                XCTAssertEqual(reopen(harness).restoredObservationDecision, .uncertain, "\(index)")
            }
        }
    }

    func testAnotherOpenWindowDoesNotEraseAStoredDoubt() async throws {
        let (harness, wire) = try bench([.lost, .server])
        let other = reopen(harness)
        await harness.model.createObservationForSelectedPatient()
        fill(other)
        other.newObservationValue = "111"
        await other.createObservationForSelectedPatient()
        XCTAssertEqual(wire.statuses, [201])
        XCTAssertEqual(reopen(harness).restoredObservationDecision, .uncertain)
    }

    func testARetypedMeasureIsTheSameWithinTheMinuteTheFormShows() async throws {
        for (seconds, same) in [(20.0, true), (-20, true), (60, false)] {
            let (harness, wire) = try bench([.storedButLost, .server])
            await harness.model.createObservationForSelectedPatient()
            let model = reopen(harness)
            fill(model)
            model.newObservationObservedAt = Self.observedAt.addingTimeInterval(seconds)
            await reviewThenSaveAsNew(model)
            XCTAssertEqual(try wire.content(1) == wire.content(0), same)
            XCTAssertEqual(wire.statuses, [201, same ? 409 : 201])
        }
    }

    private static let notNoted = "Misura non inviata: impossibile annotare l’invio su questo dispositivo. Controlla lo spazio libero o accedi di nuovo, poi riprova."

    private func sealedFiles(_ harness: LockReadHarness) throws -> [URL] {
        let folder = harness.cache.cacheDirectory.appendingPathComponent("ObservationSends", isDirectory: true)
        return try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
    }

    private func reopen(_ harness: LockReadHarness, cookie: String = "sid=reopened", patientId: String = "p1",
                        connected: Bool = true) -> PairedPatientsWorkspaceModel {
        let source = harness.model.mobileVisitClientFactory?()
        let model = PairedPatientsWorkspaceModel(
            pairedStore: HomeBasePairedStore(userDefaults: InMemoryUserDefaults.make(), keychainReader: { _, _ in .success(nil) },
                keychainWriter: { _, _, _ in .success(()) }, keychainDeleter: { _, _ in .success(()) }),
            cacheStore: harness.cache, dataSourceFactory: source.map { client in { _ in client } })
        model.serverURL = harness.context.serverURL
        model.tlsPin = harness.context.tlsPin
        model.ambulatoryId = "scope-a"
        if connected { Self.connect(model, cookie: cookie, patientId: patientId) }
        return model
    }

    private func notice(in model: PairedPatientsWorkspaceModel) throws -> ObservationDecisionNotice {
        let sections = PairedPatientClinicalSections(model: model, checkupStatusFilter: .constant(.all), confirmsDeletingCheckup: .constant(false),
            checkupDeletionCandidateId: .constant(nil), confirmsDeletingObservation: .constant(false), observationDeletionCandidateId: .constant(nil))
        let notices = parts(of: sections.body, ObservationDecisionNotice.self)
        XCTAssertEqual(notices.count, 1)
        return try XCTUnwrap(notices.first)
    }

    private func texts(_ model: PairedPatientsWorkspaceModel) throws -> [String] { try parts(of: notice(in: model).body, String.self) }

    private func parts<Part>(of value: Any, _ type: Part.Type, depth: Int = 0) -> [Part] {
        if let part = value as? Part { return [part] }
        guard depth < 40, !(value is PairedPatientsWorkspaceModel) else { return [] }
        return Mirror(reflecting: value).children.flatMap { parts(of: $0.value, type, depth: depth + 1) }
    }

    private static let alreadySaved = "Misura già registrata. Controlla l’elenco."
    private static let document = HomeBaseAttachmentSummary(id: "doc-1", patientId: "p1", name: "Documento inventato", type: "text/plain", size: 1,
        path: "", summarySnapshot: nil, parseEvidenceArtifactSnapshot: nil, ocrQueueState: nil, ocrQueueReason: nil,
        ocrQueueUpdatedAt: nil, ocrReplayArtifactSnapshot: nil, createdAt: nil)

    private static func connect(_ model: PairedPatientsWorkspaceModel, operatorId: String? = "operator-fixture", archive: String? = "archive-a",
                                cookie: String = "sid=fixture", patientId: String = "p1", client: String = "paired-fixture",
                                token: String = "paired-token-fixture", key: SymmetricKey? = OfflineCacheFixture.key) {
        model.configurePairedOnlineForTests(
            credentials: HomeBasePairedCredentials(clientId: client, clientToken: token),
            sessionCookie: cookie, operatorId: operatorId, archiveGeneration: archive, masterKey: key,
            patients: [OfflineCacheFixture.summary(id: patientId)], selectedPatient: OfflineCacheFixture.detail(id: patientId, notes: "Nota sintetica"))
    }

    private func send(_ model: PairedPatientsWorkspaceModel, _ wire: MeasureWire, asNew: Bool = false,
                      answeredWith reply: MeasureWire.Reply, during action: () async -> Void) async throws {
        let started = expectation(description: "Invio trattenuto")
        wire.holdNextSend(started)
        let sending = Task { await model.createObservationForSelectedPatient(asNew: asNew) }
        await fulfillment(of: [started], timeout: 3)
        await action()
        wire.release(reply)
        await sending.value
    }

    private func reviewThenSaveAsNew(_ model: PairedPatientsWorkspaceModel) async {
        await model.createObservationForSelectedPatient()
        await model.createObservationForSelectedPatient(asNew: true)
    }

    private func assertUnconfirmed(_ model: PairedPatientsWorkspaceModel, _ wire: MeasureWire, calls: [String] = ["POST"],
                                   file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(wire.calls, calls, file: file, line: line)
        XCTAssertNotNil(model.errorMessage, file: file, line: line)
        XCTAssertNotEqual(model.statusMessage, "Osservazione inviata al computer.", file: file, line: line)
        XCTAssertEqual([model.newObservationDisplay, model.newObservationCode, model.newObservationValue, model.newObservationUnitCode],
                       ["Glucosio", "2345-7", "110", "mg/dL"], file: file, line: line)
        XCTAssertEqual(model.newObservationObservedAt, Self.observedAt, file: file, line: line)
        XCTAssertTrue(model.observations.isEmpty, file: file, line: line)
    }

    private func form(_ replies: MeasureWire.Reply..., list: String = "[]", listStatus: Int = 200,
                      documentStatus: Int = 200) throws -> (PairedPatientsWorkspaceModel, MeasureWire) {
        let (harness, wire) = try bench(replies, list: list, listStatus: listStatus, documentStatus: documentStatus)
        return (harness.model, wire)
    }

    private func bench(_ replies: [MeasureWire.Reply], list: String = "[]", listStatus: Int = 200,
                       documentStatus: Int = 200) throws -> (LockReadHarness, MeasureWire) {
        let harness = try LockReadHarness(test: self)
        let wire = MeasureWire(replies, list: list, listStatus: listStatus)
        harness.transport.intercept = {
            guard $0.route == LockReadFixture.patient + "/attachments/doc-1" else { return wire.answer($0) }
            $0.respond(data: Data(#"{"id":"doc-1","patientId":"p1","name":"Documento inventato","type":"text/plain","size":1,"path":""}"#.utf8),
                       status: documentStatus)
            return true
        }
        fill(harness.model)
        XCTAssertTrue(harness.model.canCreateObservation)
        return (harness, wire)
    }

    private func fill(_ model: PairedPatientsWorkspaceModel) {
        model.newObservationDisplay = "Glucosio"
        model.newObservationCode = "2345-7"
        model.newObservationValue = "110"
        model.newObservationUnitCode = "mg/dL"
        model.newObservationObservedAt = Self.observedAt
    }
}

final class MeasureWire: @unchecked Sendable {
    enum Reply { case http(Int, String), lost, server, storedButLost, held(XCTestExpectation) }
    private let lock = NSLock()
    private let list: String
    private let listStatus: Int
    private var stored: Set<String> = []
    private var answered: [Int] = []
    private var pending: (request: LockReadURLProtocol, body: Data)?
    private var replies: [Reply]
    private var heldList: XCTestExpectation?
    private var bodies: [Data] = []
    private var methods: [String] = []

    init(_ replies: [Reply], list: String, listStatus: Int) {
        self.listStatus = listStatus
        self.replies = replies
        self.list = list
    }

    var calls: [String] { lock.withLock { methods } }
    var statuses: [Int] { lock.withLock { answered } }
    var sent: [Data] { lock.withLock { bodies } }

    func holdNextSend(_ started: XCTestExpectation) { lock.withLock { replies.insert(.held(started), at: 0) } }
    func holdNextList(_ started: XCTestExpectation) { lock.withLock { heldList = started } }

    func content(_ index: Int) throws -> [String: String] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(sent.dropFirst(index).first)) as? [String: String])
    }

    func onlyBody() throws -> [String: Any] {
        XCTAssertEqual(sent.count, 1)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(sent.first)) as? [String: Any])
    }

    func answer(_ request: LockReadURLProtocol) -> Bool {
        guard request.route.hasPrefix(LockReadFixture.patients + "/"), request.route.hasSuffix("/observations") else { return false }
        let method = request.request.httpMethod ?? ""
        let next = lock.withLock { () -> Reply in
            methods.append(method)
            guard method == "POST" else {
                defer { heldList = nil }
                return heldList.map(Reply.held) ?? .http(listStatus, list)
            }
            bodies.append(Self.body(request.request))
            return replies.isEmpty ? .lost : replies.removeFirst()
        }
        reply(next, to: request, body: lock.withLock { bodies.last ?? Data() })
        return true
    }

    func release(_ answer: Reply) {
        guard let held = lock.withLock({ takePending() }) else { return XCTFail("Nessun invio trattenuto") }
        reply(answer, to: held.request, body: held.body)
    }

    private func takePending() -> (request: LockReadURLProtocol, body: Data)? {
        defer { pending = nil }
        return pending
    }

    private func store(_ body: Data) -> (Int, String) {
        let sent = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
        let id = sent?["id"] as? String ?? UUID().uuidString
        return lock.withLock {
            let status = stored.insert(id).inserted ? 201 : 409
            answered.append(status)
            return (status, status == 201 ? #"{"id":"\#(id)","version":1}"# : #"{"error":"Conflict"}"#)
        }
    }

    private func reply(_ reply: Reply, to request: LockReadURLProtocol, body: Data) {
        switch reply {
        case .server:
            let (status, text) = store(body)
            request.respond(data: Data(text.utf8), status: status)
        case .storedButLost:
            _ = store(body)
            request.client?.urlProtocol(request, didFailWithError: URLError(.networkConnectionLost))
        case .held(let started):
            lock.withLock { pending = (request, body) }
            started.fulfill()
        case .http(let status, let text): request.respond(data: Data(text.utf8), status: status)
        case .lost: request.client?.urlProtocol(request, didFailWithError: URLError(.networkConnectionLost))
        }
    }

    private static func body(_ request: URLRequest) -> Data {
        if let data = request.httpBody { return data }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var bytes = [UInt8](repeating: 0, count: 4096)
        while case let count = stream.read(&bytes, maxLength: bytes.count), count > 0 { data.append(contentsOf: bytes.prefix(count)) }
        return data
    }
}
