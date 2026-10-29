use mediflow_patient_client::PatientProfile;

#[test]
fn patient_names_follow_surname_then_given_name_without_changing_identity() {
    let patient: PatientProfile = serde_json::from_value(serde_json::json!({
        "id":"synthetic-name", "firstName":"Xset", "lastName":"Zdemo", "birthDate":null,
        "taxCode":"SYNTHETIC", "notes":null, "version":1, "isArchived":false
    }))
    .unwrap();
    assert_eq!(patient.display_name().raw_for_search(), "Zdemo Xset");
    assert!(patient.matches_query("zdemo xset"));
    assert_eq!(patient.first_name, "Xset");
    assert_eq!(patient.last_name, "Zdemo");
}

#[test]
fn patient_name_preserves_compound_names_and_handles_missing_parts() {
    use mediflow_patient_client::format_patient_name;
    for (first, last, expected) in [
        (
            " Xdema Luisa ",
            " D’Zalias Zcase ",
            "D’Zalias Zcase Xdema Luisa",
        ),
        ("Xset", "", "Xset"),
        ("", "Zdemo", "Zdemo"),
        (" ", " ", ""),
    ] {
        assert_eq!(format_patient_name(first, last), expected);
    }
}
