import assert from 'node:assert/strict';
import test from 'node:test';
import { flatten, mountContract, text } from '../settings/settings-presentation.test-support.ts';
import * as formatCount from '../../lib/format-count';

const area = (status: string, patients: unknown[] = []) => mountContract('components/kree8/areas/live-governance-area.tsx', 'LiveGovernanceArea', {
    props: { patientState: { status, patients } },
    imports: { '@/lib/format-count': formatCount, '../cockpit-shared': { PillBadge: 'span' } },
}).render();
const shown = (status: string, patients?: unknown[]) => text(area(status, patients));

test('un elenco non letto non diventa zero pazienti e la postazione non si dichiara operativa', () => {
    for (const status of ['error', 'loading', 'idle']) assert.doesNotMatch(shown(status), /\d+ pazient/u, status);
    assert.match(shown('error'), /Elenco dei pazienti non disponibile/u);
    assert.equal(flatten(area('error')).some(node => text(node.props.children) === 'operativo'), false);
    assert.match(shown('ready'), /0 pazienti disponibili in elenco/u);
    assert.match(shown('ready', [{}]), /1 paziente disponibile in elenco/u);
});
