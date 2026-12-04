import Foundation
import MediFlowCore

protocol MobileSnapshotClinicalRow: Decodable {
    var patientId: String { get }
    var deletedAt: Date? { get }
}

extension HomeBaseTherapySummary: MobileSnapshotClinicalRow {}
extension HomeBaseCheckupSummary: MobileSnapshotClinicalRow {}
extension HomeBaseEntrySummary: MobileSnapshotClinicalRow {}

@MainActor
struct MobileOfflineSnapshotInventory {
    enum Section: String {
        case therapies, checkups, entries

        var status: String? {
            switch self {
            case .therapies: return PairedTherapyStatus.active.rawValue
            case .checkups: return PairedCheckupStatus.pending.rawValue
            case .entries: return nil
            }
        }

        var limit: Int { self == .entries ? 20 : HomeBaseClinicalListLimit.boundaryMaximum }
    }

    private struct PatientRevision: Decodable {
        let id: String
        let version: Int
        let updatedAt: Date
        let deletedAt: Date?
    }

    private struct Profile: Decodable {
        let detail: HomeBasePatientDetail

        private enum Field: String, CodingKey { case allergies, diagnoses, phone, address, caregiver, isArchived }

        init(from decoder: Decoder) throws {
            let fields = try decoder.container(keyedBy: Field.self)
            let required: [(Field, String)] = [(.allergies, "Allergie"), (.diagnoses, "Diagnosi"), (.phone, "Telefono"),
                (.address, "Indirizzo"), (.caregiver, "Persona di riferimento"), (.isArchived, "Stato della scheda")]
            for (field, label) in required where !fields.contains(field) { throw MobileOfflineSyncError.missingField(label) }
            detail = try HomeBasePatientDetail(from: decoder)
        }
    }

    private struct ClinicalRevision: MobileSnapshotClinicalRow {
        let id: String
        let patientId: String
        let version: Int
        let updatedAt: Date
        let deletedAt: Date?
        let status: String?
    }

    let patientsURL: URL
    let session: URLSession
    let credentials: HomeBasePairedCredentials
    let cookie: String
    let checkSession: @MainActor () throws -> Void

    func index() async throws -> [MobilePatientIndexEntry] {
        let rows: [PatientRevision] = try await completeResponse(at: patientsURL)
        return try rows.map {
            try Self.validatePatientID($0.id)
            return .init(id: $0.id, version: $0.version, updatedAt: $0.updatedAt, deletedAt: $0.deletedAt)
        }
    }

    func patient(_ id: String) async throws -> HomeBasePatientDetail {
        try Self.validatePatientID(id)
        let profile: Profile = try await completeResponse(at: patientsURL.appendingPathComponent(id))
        guard profile.detail.id == id else { throw MobileOfflineSyncError.incompleteInventory }
        return profile.detail
    }

    static func validatePatientID(_ id: String) throws {
        guard !id.isEmpty, id != ".", id != "..", !id.contains("/") else { throw MobileOfflineSyncError.incompleteInventory }
    }

    func clinicalDigest(patientID: String) async throws -> Data {
        func stamps(_ section: Section) async throws -> [MobilePatientIndexEntry.ClinicalRow] {
            let selected: [ClinicalRevision] = try await rows(section, patientID: patientID) {
                section.status == nil || section.status == $0.status
            }
            return selected.map { .init(id: $0.id, version: $0.version, updatedAt: $0.updatedAt) }
        }
        let therapies = try await stamps(.therapies)
        let checkups = try await stamps(.checkups)
        let notes = try await stamps(.entries)
        return try MobilePatientIndexEntry.clinicalDigest(therapies: therapies, checkups: checkups, notes: notes)
    }

    func rows<Row: MobileSnapshotClinicalRow>(_ section: Section, patientID: String, including include: (Row) -> Bool) async throws -> [Row] {
        try Self.validatePatientID(patientID)
        var query = [URLQueryItem(name: "limit", value: String(section.limit))]
        if let status = section.status { query.append(.init(name: "status", value: status)) }
        let url = patientsURL.appendingPathComponent(patientID).appendingPathComponent(section.rawValue).appending(queryItems: query)
        let result: [Row] = try await completeResponse(at: url)
        guard result.allSatisfy({ $0.patientId == patientID }), result.count <= section.limit else {
            throw MobileOfflineSyncError.incompleteInventory
        }
        if section != .entries, result.count == section.limit {
            throw MobileOfflineSyncError.incompleteCollection(section == .therapies ? "le terapie" : "i controlli")
        }
        return result.filter { $0.deletedAt == nil && include($0) }
    }

    private func completeResponse<Value: Decodable>(at url: URL) async throws -> Value {
        try checkSession()
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData)
        request.setValue(credentials.clientId, forHTTPHeaderField: "x-mediflow-paired-client-id")
        request.setValue(credentials.clientToken, forHTTPHeaderField: "x-mediflow-paired-client-token")
        request.setValue(cookie, forHTTPHeaderField: "Cookie")
        request.setValue("native", forHTTPHeaderField: "X-MediFlow-Source-Surface")
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        let (data, response) = try await session.data(for: request)
        try checkSession()
        guard let http = response as? HTTPURLResponse else { throw MobileOfflineSyncError.incompleteInventory }
        if http.statusCode == 401 || http.statusCode == 403 { throw MobileOfflineSyncError.unauthorized }
        guard http.statusCode == 200, http.url == url, http.value(forHTTPHeaderField: "Content-Range") == nil,
              http.value(forHTTPHeaderField: "Link")?.range(of: #"\brel\s*=\s*"?next\b"#, options: [.regularExpression, .caseInsensitive]) == nil else {
            throw MobileOfflineSyncError.incompleteInventory
        }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = HomeBaseDateCoding.tolerantISO8601Strategy
        do { return try decoder.decode(Value.self, from: data) }
        catch let omission as MobileOfflineSyncError { throw omission }
        catch { throw MobileOfflineSyncError.incompleteInventory }
    }
}
