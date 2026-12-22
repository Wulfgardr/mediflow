import Foundation

public struct PatientAllergy: Codable, Equatable, Sendable {
    public let id: String?
    public let substance: String
    public let reaction: String?
    public let severity: String?
    public let attestation: HomeBaseJSONValue?
    public var displayText: String { [substance, clinicalLabel(attestation)].compactMap { $0 }.joined(separator: " · ") }
}

func clinicalLabel(_ value: HomeBaseJSONValue?) -> String? {
    guard case .object(let fields) = value, case .string(let status) = fields["status"],
          let label = ["documented": "Con riscontro", "reported": "Riferito", "to_verify": "Da accertare"][status] else { return nil }
    if status == "reported", fields["by"] == .string("clinician") { return "Valutazione del medico" }
    guard case .string(let by) = fields["by"],
          let speaker = ["patient": "paziente", "caregiver": "familiare o assistente", "clinician": "medico"][by] else { return label }
    return label + " · " + speaker
}

/// Reads ADR 0182 without inferring allergies from free text.
public enum PatientAllergiesCodec {
    public static func decodeResult(_ raw: String?) -> StructuredFieldRead<[PatientAllergy]> {
        guard let raw, !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return .absent }
        guard let data = raw.data(using: .utf8),
              let values = try? JSONDecoder().decode([PatientAllergy].self, from: data),
              values.allSatisfy({ !$0.substance.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                  && ($0.severity.map { ["mild", "moderate", "severe"].contains($0) } ?? true) }) else {
            return .unreadable
        }
        return values.isEmpty ? .absent : .present(values)
    }
}
