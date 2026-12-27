import { useSyncExternalStore, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { VisitQueue } from '../../app/da-decidere/visit-queue';
import { RuntimeTwinPatientNavigation, RuntimeTwinWorkspace } from '../../components/runtime-twin-workspace';
import { RuntimeTwinDesignProvider } from '../../components/runtime-twin-design';
import { ConfirmProvider } from '../../components/ui/confirm-dialog';
import { ToastProvider } from '../../components/ui/toast-provider';
import { PrivacyProvider } from '../../components/privacy-provider';
import { ThemeProvider } from '../../components/theme-provider';
import { db, type Patient } from '../../lib/db';
import { generateMasterKey } from '../../lib/security/security';
import { checkAuthHealthRequest } from '../../lib/security/client-auth-api';
import type { AgentVisitReview } from '../../lib/agent-visit-review';
import type { AgentItemDecision, AgentItemDecisionReceipt } from '../../lib/agent-visit-application-contract';

export { currentDecisions } from '../../lib/agent-incoming';

const region = new EventTarget();
const subscribe = (notify: () => void) => {
    region.addEventListener('change', notify);
    return () => region.removeEventListener('change', notify);
};
function publish() { region.dispatchEvent(new Event('change')); }
const scenario = new URLSearchParams(location.search);
const firstVisit = scenario.has('first');
const id = 'synthetic-visit';
const patient: Patient = { id: 'one', firstName: 'Persona', lastName: 'Sintetica', taxCode: 'TEST', version: 1,
    address: '', phone: '', createdAt: new Date(), updatedAt: new Date() };
const review: AgentVisitReview = {
    visit: { cassette: { id, revision: 1, archiveGeneration: 'synthetic', status: 'closed', depositedAt: 1 }, anchor: {}, items: [
        scenario.has('observation')
            ? { id: 'observation', kind: 'observation', value: { values: { display: 'Misura sintetica', value: '1', unit: 'grammi', unitCode: 'g' } } }
            : { id: 'therapy', kind: 'therapy', value: { values: { drugName: 'Farmaco sintetico', dosage: 'Dose iniziale', status: 'active' } } },
        { id: 'pdf', kind: 'pdf', value: { name: 'Allegato sintetico.pdf' } },
    ] }, patient: firstVisit ? null : patient, newPatient: firstVisit ? { proposed: { firstName: 'Persona', lastName: 'Sintetica', taxCode: 'TEST' },
        ambulatoryId: 'site', birthDate: null, physicianTaxCode: undefined, pdfIdentities: [], sources: [] } : null, documents: [], appliedItemIds: [], discardedItemIds: [], correctedItemIds: [],
    currentSummary: new Map(), blockers: [], proposalBlockers: [], itemBlockers: new Map(), itemNeeds: new Map(), inRecordItemIds: [],
};
let snapshot: ComponentProps<typeof VisitQueue> = { visits: [review], unreadableVisits: [], patients: [], busy: false, refreshing: false,
    applicationErrors: new Map(), drafts: {}, identities: {}, batch: null, error: null };

export async function decideAgentVisitItem(current: AgentVisitReview, itemId: string, decision: AgentItemDecision,
    correction?: Record<string, string>, onCommitted?: (receipt: AgentItemDecisionReceipt) => void) {
    snapshot = { ...snapshot, busy: true, applicationErrors: new Map() };
    publish();
    const response = await fetch('/decision', { method: 'POST', body: JSON.stringify({ itemId, decision, correction }) }).catch((error: unknown) => {
        snapshot = { ...snapshot, busy: false };
        publish();
        throw error;
    });
    if (!response.ok) {
        snapshot = { ...snapshot, busy: false, applicationErrors: new Map([[id, { itemId, message: 'Decisione non confermata.' }]]) };
        publish();
        return false;
    }
    const updated = { ...current, appliedItemIds: [...current.appliedItemIds], correctedItemIds: [...current.correctedItemIds], discardedItemIds: [...current.discardedItemIds] };
    if (decision === 'discard') updated.discardedItemIds.push(itemId);
    else updated.appliedItemIds.push(itemId);
    if (decision === 'correct') updated.correctedItemIds.push(itemId);
    const complete = updated.appliedItemIds.length + updated.discardedItemIds.length === current.visit.items.length;
    snapshot = { ...snapshot, visits: [updated] };
    publish();
    onCommitted?.({ visitId: id, itemId, decision, eventId: 'synthetic-event', status: 'decided', patientVersion: 2, visitState: complete ? 'decided' : 'partial' });
    snapshot = { ...snapshot, busy: false, visits: complete ? [] : [updated] };
    publish();
    return true;
}

export function stageNewAgentVisitItem(visitId: string, revision: number, itemId: string, decision: { decision: AgentItemDecision } | null) {
    snapshot = { ...snapshot, drafts: { [visitId]: { revision, decisions: decision ? { [itemId]: decision } : {} } } };
    publish();
    return true;
}

export const readIncomingAgentPdf = async () => ({ name: 'Allegato sintetico.pdf', base64: 'JVBERi0=' });
export const readDocumentPreview = async () => ({ kind: 'text', text: await (await fetch('/preview')).text() });
export const unused = () => { throw new Error('Unexpected fixture boundary'); };
export const canDiscardIncomingAgentVisit = () => true;
export const releaseDocumentPreview = () => {};
const router = { prefetch: (href: string) => window.dispatchEvent(new CustomEvent('prefetch', { detail: href })) };
export const useRouter = () => router;
export const usePathname = () => useSyncExternalStore(subscribe, () => location.pathname);
function navigate(href: string) { history.pushState(null, '', href); publish(); }
export function FixtureLink({ href, onClick, onNavigate, prefetch, ...props }: ComponentProps<'a'> & {
    href: string; onNavigate?: () => void; prefetch?: boolean;
}) {
    void prefetch;
    return <a {...props} href={href} onClick={event => {
        onClick?.(event);
        if (event.defaultPrevented || event.ctrlKey || event.metaKey) return;
        event.preventDefault(); onNavigate?.(); navigate(href);
    }} />;
}
export const useSecurity = () => ({ user: {}, lock: () => { db.setKey(null); publish(); } });

function Fixture() {
    const data = useSyncExternalStore(subscribe, () => snapshot);
    const unlocked = useSyncExternalStore(subscribe, () => db.isKeySet());
    if (!unlocked) return <p>Sessione bloccata</p>;
    return <RuntimeTwinDesignProvider><ToastProvider><ConfirmProvider><ThemeProvider><PrivacyProvider>
        <RuntimeTwinWorkspace><main style={{ padding: 64 }}>
            <RuntimeTwinPatientNavigation active="quadro" items={[{ href: '#quadro', label: 'Quadro' }, { href: '#identita', label: 'Anagrafica' }]} />
            {['one', 'two', 'three'].map(record => <button key={record} onClick={() => navigate('/patients/' + record + '/modules')}>{record}</button>)}
            <VisitQueue {...data} />
        </main></RuntimeTwinWorkspace>
    </PrivacyProvider></ThemeProvider></ConfirmProvider></ToastProvider></RuntimeTwinDesignProvider>;
}

async function start() {
    db.setKey(await generateMasterKey());
    await checkAuthHealthRequest();
    document.addEventListener('click', event => {
        if ((event.target as Element).closest('button[aria-label="Blocca"], button[title="Blocca"]')) {
            document.documentElement.dataset.lockSameEvent = String(!db.isKeySet());
        }
    });
    createRoot(document.getElementById('root')!).render(<Fixture />);
}
void start();
