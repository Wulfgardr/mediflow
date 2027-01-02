import CryptoKit
import Foundation
import MediFlowCore

struct LocalDiaryDraft: Codable {
    let context: MobileVisitContext
    let id: String
    let date: Date
    let title: String
    let type: String
    let html: String
    let attachmentIDs: Set<String>
    let transcript: String
    let response: HomeBaseVisitDraftResponse?
    let retries: [Retry]

    struct Retry: Codable {
        let intent: DiaryCreateIntent
        let payload: MobileVisitEntryPayload
    }
}

struct DiaryCreateIntent: Codable, Equatable {
    let type: String
    let title: String?
    let content: String
    let attachmentIDs: Set<String>
}

struct MobileVisitStore {
    let directory: URL
    private let fileManager: FileManager
    private let afterSave: (URL) throws -> Void
    private static let aad = Data("MediFlow.mobile-visit.v1".utf8)
    var fileURL: URL { directory.appendingPathComponent("visit-vault.v1") }
    var exists: Bool { fileManager.fileExists(atPath: fileURL.path) }

    init(directory: URL, fileManager: FileManager = .default,
         afterSave: @escaping (URL) throws -> Void = MobileVisitStore.protect) {
        self.directory = directory
        self.fileManager = fileManager
        self.afterSave = afterSave
    }

    static func applicationStore() throws -> Self {
        guard let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            throw MobileVisitError.storage
        }
        return Self(directory: support.appendingPathComponent("MediFlow/VisitDossiers", isDirectory: true))
    }

    func read(key: SymmetricKey) throws -> [MobileVisitRecord] {
        guard exists else { return [] }
        do {
            let ciphertext = try Data(contentsOf: fileURL)
            let plaintext = try AES.GCM.open(AES.GCM.SealedBox(combined: ciphertext), using: key, authenticating: Self.aad)
            let records = try JSONDecoder().decode([MobileVisitRecord].self, from: plaintext)
            guard Set(records.map(\.id)).count == records.count,
                  Set(records.map { $0.note.id }).count == records.count,
                  records.allSatisfy({ $0.dossier.context.isValid && $0.note.context.isValid && $0.note.context == $0.dossier.context
                      && $0.preparationLoginDigest.count == 32 && $0.note.revision >= 0 && $0.note.text.count <= 100_000
                      && Set($0.dossier.sections.map(\.id)).count == $0.dossier.sections.count
                      && $0.dossier.sections.allSatisfy { Set($0.rows.map(\.id)).count == $0.rows.count } }) else {
                throw MobileVisitError.corrupt
            }
            return records
        } catch { throw MobileVisitError.corrupt }
    }

    func write(_ records: [MobileVisitRecord], key: SymmetricKey) throws {
        try writeEncrypted(records, to: fileURL, key: key, aad: Self.aad)
    }

    func draftURL(for context: MobileVisitContext, masterKey: SymmetricKey) throws -> URL {
        let fields = ["MediFlow.diary.v1", context.tlsPin, context.pairedClientID, context.pairedTokenDigest.base64EncodedString(),
                      context.archiveGeneration, context.operatorID, context.scopeID, context.patientID]
        return try sealedURL(prefix: "diary", fields: fields, masterKey: masterKey)
    }

    func sealedURL(prefix: String, fields: [String?], masterKey: SymmetricKey) throws -> URL {
        let tag = HMAC<SHA256>.authenticationCode(for: try JSONEncoder().encode(fields), using: masterKey)
        let name = tag.map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent("\(prefix)-\(name).v1")
    }

    func readDraft(at url: URL, key: SymmetricKey) throws -> LocalDiaryDraft {
        try readSealed(LocalDiaryDraft.self, at: url, key: key)
    }

    func readSealed<Value: Decodable>(_ type: Value.Type, at url: URL, key: SymmetricKey) throws -> Value {
        let box = try AES.GCM.SealedBox(combined: Data(contentsOf: url))
        let data = try AES.GCM.open(box, using: key, authenticating: Data(url.lastPathComponent.utf8))
        return try JSONDecoder().decode(type, from: data)
    }

    func saveDraft(_ draft: LocalDiaryDraft, at url: URL, key: SymmetricKey) throws {
        if fileManager.fileExists(atPath: url.path) {
            let previous = try readDraft(at: url, key: key)
            guard previous.id == draft.id, previous.context == draft.context else { throw MobileVisitError.occupied }
        }
        try replaceSealed(draft, at: url, key: key)
    }

    func removeSealed(at url: URL) throws {
        guard fileManager.fileExists(atPath: url.path) else { return }
        try fileManager.removeItem(at: url)
    }

    func replaceSealed(_ value: some Encodable, at url: URL, key: SymmetricKey) throws {
        let staged = directory.appendingPathComponent(UUID().uuidString)
        defer { try? fileManager.removeItem(at: staged) }
        try writeEncrypted(value, to: staged, key: key, aad: Data(url.lastPathComponent.utf8))
        if fileManager.fileExists(atPath: url.path) {
            _ = try fileManager.replaceItemAt(url, withItemAt: staged, options: .usingNewMetadataOnly)
        } else {
            try fileManager.moveItem(at: staged, to: url)
        }
    }

    private func writeEncrypted(_ value: some Encodable, to fileURL: URL, key: SymmetricKey, aad: Data) throws {
        do {
            try fileManager.createDirectory(at: directory, withIntermediateDirectories: true,
                                            attributes: [.posixPermissions: 0o700])
            try Self.protect(directory)
            let plaintext = try JSONEncoder().encode(value)
            guard let ciphertext = try AES.GCM.seal(plaintext, using: key, authenticating: aad).combined else {
                throw MobileVisitError.storage
            }
            #if os(iOS)
            try ciphertext.write(to: fileURL, options: [.atomic, .completeFileProtection])
            #else
            try ciphertext.write(to: fileURL, options: .atomic)
            #endif
            try fileManager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
            try afterSave(fileURL)
        } catch { throw MobileVisitError.storage }
    }

    static func protect(_ target: URL) throws {
        var url = target
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try url.setResourceValues(values)
        guard try url.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true else {
            throw MobileVisitError.storage
        }
        #if os(iOS)
        try FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: url.path)
        let protection = try FileManager.default.attributesOfItem(atPath: url.path)[.protectionKey]
        let rawProtection = (protection as? FileProtectionType)?.rawValue ?? (protection as? String)
        #if targetEnvironment(simulator)
        guard rawProtection == nil || rawProtection == FileProtectionType.complete.rawValue else {
            throw MobileVisitError.storage
        }
        #else
        guard rawProtection == FileProtectionType.complete.rawValue else { throw MobileVisitError.storage }
        #endif
        #endif
    }
}
