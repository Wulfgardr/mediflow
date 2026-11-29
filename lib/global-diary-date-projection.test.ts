import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { stripMarkdownMarks } from './clinical-rich-text';
import { clinicalEntryTypeLabel, formatWorkspaceDate, type Kree8Patient } from './patient-workspace';
import { PATIENT_DIARY_WORKFLOW_LABELS, patientDiaryRegistration, patientDiaryWorkflowState } from './patient-diary-metadata';

const diarySource = ts.createSourceFile('cockpit-shared.tsx', readFileSync(new URL('../components/kree8/cockpit-shared.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const diaryFunctions = ['metadataRecord', 'firstText', 'entryPresentation', 'compactClinicalText', 'buildGlobalDiaryState'];
const declarations = diaryFunctions.map(name => {
    const declaration = diarySource.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
    assert.ok(declaration, `Missing production helper ${name}`);
    return declaration.getText(diarySource);
}).join('\n');
const buildDiary = runInNewContext(ts.transpileModule(declarations, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText + '\nbuildGlobalDiaryState;',
    { stripMarkdownMarks, clinicalEntryTypeLabel, formatWorkspaceDate, patientDiaryRegistration, patientDiaryWorkflowState, PATIENT_DIARY_WORKFLOW_LABELS }) as (entries: { id: string; patientId: string; date: unknown; content: string; deletedAt?: string }[], patients: Kree8Patient[], includeEntries?: boolean) => { activeCount: number; patientCount: number; entries: { monthLabel: string; dateLabel: string }[] };

for (const [label, date] of [['invalid', 'not-a-date'], ['null', null], ['absent', undefined]] as const) {
    test(`global diary month remains readable for ${label} date`, () => {
        const state = buildDiary([{ id: 'invented-entry', patientId: 'invented-patient', date, content: 'Invented software fixture.' }], []);
        assert.equal(state.entries[0].monthLabel, 'Voci recenti');
        assert.equal(state.entries[0].dateLabel, 'n/d');
    });
}

test('global diary preserves the valid date month', () => {
    const state = buildDiary([{ id: 'invented-entry', patientId: 'invented-patient', date: '2026-10-15T12:00:00.000Z', content: 'Invented software fixture.' }], []);
    assert.equal(state.entries[0].monthLabel, 'ottobre 2026');
    assert.notEqual(state.entries[0].dateLabel, 'n/d');
});


test('the diary count outside its view does not project clinical entries', () => {
    let detailsRead = 0;
    const entries = Array.from({ length: 52 }, (_, index) => ({
        id: 'invented-entry-' + index,
        patientId: 'invented-patient-' + index % 2,
        date: '2026-10-15T12:00:00.000Z',
        deletedAt: index === 0 ? '2026-10-16' : undefined,
        get content() { detailsRead++; return 'Invented software fixture.'; },
    }));
    const state = buildDiary(entries, [], false);
    assert.equal(detailsRead, 0);
    assert.equal(state.entries.length, 0);
    assert.equal(state.activeCount, 49);
    assert.equal(state.patientCount, 2);
});
