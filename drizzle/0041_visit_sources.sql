ALTER TABLE patients ADD COLUMN exemption_details TEXT;
ALTER TABLE entries ADD COLUMN source_entry_id TEXT REFERENCES entries(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE therapies ADD COLUMN source_entry_id TEXT REFERENCES entries(id) ON DELETE SET NULL;
ALTER TABLE prosthetic_prescriptions ADD COLUMN source_entry_id TEXT REFERENCES entries(id) ON DELETE SET NULL;
