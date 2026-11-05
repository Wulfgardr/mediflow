use mediflow_patient_client::{ClinicalCode, PersonName};
pub fn search_name(name: &PersonName) -> String {
    name.raw_for_search().to_lowercase()
}
pub fn copy_name(name: &PersonName) -> String {
    name.raw_for_clipboard().to_owned()
}
pub fn copy_code(code: &ClinicalCode) -> String {
    code.raw_for_clipboard().to_owned()
}
pub fn edit_code(code: &ClinicalCode) -> String {
    code.raw_for_editor().to_owned()
}

/// Nome breve dell'identificativo accanto al valore: un codice senza etichetta non
/// dice che cosa sia. Stessa regola del web (`lib/patient-identifier-label.ts`) e
/// dell'app Apple (`PairedPatientsWorkspaceSupport.identifierLabel`).
pub fn identifier_label(code: &ClinicalCode) -> &'static str {
    let normalized = code.raw_for_clipboard().trim().to_uppercase();
    if normalized.starts_with("STP") {
        "STP"
    } else if normalized.starts_with("ENI") {
        "ENI"
    } else {
        "CF"
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn identifier_carries_its_name() {
        assert_eq!(identifier_label(&"CF_TEST_00000001".into()), "CF");
        assert_eq!(identifier_label(&"STP_TEST_0000169".into()), "STP");
        assert_eq!(identifier_label(&" eni_test_0000170".into()), "ENI");
    }
    #[test]
    fn non_rendering_projections_preserve_original_text_except_search_case() {
        let name: PersonName = "D’Źalias Тесты".into();
        let code: ClinicalCode = "S52.521A".into();
        assert_eq!(search_name(&name), "d’źalias тесты");
        assert_eq!(copy_name(&name), "D’Źalias Тесты");
        assert_eq!(copy_code(&code), "S52.521A");
        assert_eq!(edit_code(&code), "S52.521A");
    }
}
