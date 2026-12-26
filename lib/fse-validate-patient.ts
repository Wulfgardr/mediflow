import 'server-only';

import { and, eq, isNull } from 'drizzle-orm';
import { dbServer } from './db-server';
import { observations, patients, therapies } from './schema';
import { activePatients } from './patient-lifecycle';
import { measuredNumber } from './observation-range';
import {
    hasAtcInCatalog,
    validateObservationDocument,
    validateTherapyDocumentWithLookup,
} from './fse-validation';
import type {
    ValidatePatientExportResponse,
    ValidationItem,
    ValidationSummary,
} from './fse-validate-patient-contract';

export function getFseValidatePatientId(request: Request): string | null {
    const { searchParams } = new URL(request.url);
    const patientId = searchParams.get('patientId')?.trim() ?? '';
    return patientId.length > 0 ? patientId : null;
}

export function buildFseValidationSummary(items: ValidationItem[]): ValidationSummary {
    return {
        total: items.length,
        ok: items.filter((item) => item.ok).length,
        withErrors: items.filter((item) => item.errors.length > 0).length,
        withWarnings: items.filter((item) => item.warnings.length > 0).length,
        errorCount: items.reduce((sum, item) => sum + item.errors.length, 0),
        warningCount: items.reduce((sum, item) => sum + item.warnings.length, 0),
        items,
    };
}

export async function validatePatientExport(patientId: string): Promise<ValidatePatientExportResponse | null> {
    const patient = await dbServer
        .select({ id: patients.id })
        .from(patients)
        .where(and(eq(patients.id, patientId), activePatients()))
        .get();
    if (!patient) return null;

    const [therapyRows, observationRows] = await Promise.all([
        dbServer.select().from(therapies).where(and(eq(therapies.patientId, patientId), isNull(therapies.deletedAt))),
        dbServer.select().from(observations).where(and(eq(observations.patientId, patientId), isNull(observations.deletedAt))),
    ]);

    const therapyItems = await Promise.all(therapyRows.map(async (therapy) => {
        const { errors, warnings } = await validateTherapyDocumentWithLookup({
            drugName: therapy.drugName,
            aic: therapy.aic,
            atc: therapy.atc,
        }, hasAtcInCatalog);
        return {
            id: therapy.id,
            ok: errors.length === 0,
            errors,
            warnings,
        } satisfies ValidationItem;
    }));

    const observationItems = observationRows.map((observation) => {
        const { errors, warnings } = validateObservationDocument({
            codeSystem: observation.codeSystem,
            code: observation.code,
            unitSystem: observation.unitSystem,
            unitCode: observation.unitCode,
            value: measuredNumber(observation),
        });
        return {
            id: observation.id,
            ok: errors.length === 0,
            errors,
            warnings,
        } satisfies ValidationItem;
    });

    const therapyMedication = buildFseValidationSummary(therapyItems);
    const observationVitals = buildFseValidationSummary(observationItems);

    return {
        patientId,
        hasErrors: therapyMedication.errorCount + observationVitals.errorCount > 0,
        hasWarnings: therapyMedication.warningCount + observationVitals.warningCount > 0,
        therapyMedication,
        observationVitals,
    };
}
