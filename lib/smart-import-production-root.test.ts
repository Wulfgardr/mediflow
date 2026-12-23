import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = process.cwd();
const pagePath = path.join(root, 'app/patients/[id]/modules/page.tsx');

test('patient modules excludes Smart Import UI and legacy apply paths', () => {
    const source = fs.readFileSync(pagePath, 'utf8');

    assert.doesNotMatch(source, /PatientSmartImportFabricPreviewCard|patient-smart-import-projection-capture/u);
    assert.doesNotMatch(source, /PatientSmartImportPanel|patient-smart-import-panel/u);
    assert.doesNotMatch(source, /patient-smart-import-service/u);
    assert.doesNotMatch(source, /onReviewSnapshotChange|setSmartImportReview/u);
});

test('the production page cannot reach the retired apply route', () => {
    const page = fs.readFileSync(pagePath, 'utf8');

    assert.doesNotMatch(fs.readFileSync(path.join(root, 'lib/db.ts'), 'utf8'), /applyPatientSmartImport|\/smart-import`/u);
    assert.doesNotMatch(page, /api\/patients\/.*smart-import/u);
});

test('the production queue excludes Smart Import rows', () => {
    const source = fs.readFileSync(path.join(root, 'lib/domain/documents/patient-review-queue-summary.ts'), 'utf8');

    assert.doesNotMatch(source, /smart-import|Smart Import/u);
});
