import PrivacyBlur from '@/components/privacy-blur';
import { cdaDocumentDateLocator } from '@/lib/domain/documents/dossier-cda-date';
import { cdaPassageId, linkCdaPagePassages, type CdaPdfSteps, type DossierCda } from '@/lib/domain/documents/pdf-cda-source';

const abstention = {
    ambiguous_attachment: 'Più allegati CDA2 o riferimenti agli allegati ambigui.',
    ambiguous_identity: 'Il CDA2 contiene un’identità ambigua.',
    discordant_identity: 'L’identità nel CDA2 non corrisponde alla scheda.',
    draft: 'Il documento è in bozza o ha uno stato che richiede verifica.',
    invalid_xml_or_cda: 'Il contenuto XML è illeggibile o il CDA2 non è strutturato.',
    unsupported_attachment: 'Il formato dell’allegato interno non è supportato.',
    unavailable: 'Impossibile verificare gli allegati del PDF.',
    resource_limit: 'Gli allegati del PDF superano i limiti di lettura.',
} satisfies Record<Extract<DossierCda, { status: 'abstained' }>['reason'], string>;

export function DossierCdaEvidence({ cda, stepMap }: { cda: DossierCda; stepMap?: CdaPdfSteps }) {
    if (cda.status === 'abstained') return <small data-testid="dossier-cda-abstained">{abstention[cda.reason]}</small>;
    const pages = linkCdaPagePassages(cda, stepMap);
    return <details data-testid="dossier-cda">
        <summary>Allegato CDA2</summary>
        {cda.title ? <p><PrivacyBlur>{cda.title}</PrivacyBlur></p> : null}
        {cda.documentDate ? <details data-cda-passage={cdaDocumentDateLocator(cda)}>
            <summary>Data di creazione · <PrivacyBlur><time dateTime={cda.documentDate.day}>{cda.documentDate.day}</time></PrivacyBlur></summary>
            <code>{cda.documentDate.path}</code> <PrivacyBlur><code>{cda.documentDate.value}</code></PrivacyBlur>
        </details> : null}
        {cda.coverage === 'partial' ? <p>Alcuni codici superano il limite di lettura. Il CDA2 è consultabile.</p> : null}
        <details>
            <summary>Impronte SHA-256</summary>
            <dl><dt>PDF</dt><dd><code>{cda.sourceSha256}</code></dd>
                <dt>Allegato XML</dt><dd><code>{cda.attachmentSha256}</code></dd></dl>
        </details>
        {cda.sections.map((section) => {
            const id = cdaPassageId(cda, section);
            const page = pages.get(id);
            return <details key={id} data-cda-passage={id}>
                <summary>{section.title ? <PrivacyBlur>{section.title}</PrivacyBlur> : 'Sezione senza titolo'}</summary>
                <small>{page ? `Pagina ${page.page}` : 'Passo nell’XML'}</small>
                {section.codesOmitted ? <small>Alcuni codici di questa sezione sono omessi.</small> : null}
                {section.narrative ? <p><PrivacyBlur>{section.narrative}</PrivacyBlur></p> : null}
                {section.codes.length ? <ul>{section.codes.map((code) => {
                    const codeId = cdaPassageId(cda, code);
                    const codePage = pages.get(codeId);
                    return <li key={codeId} data-cda-passage={codeId}>
                        <PrivacyBlur>{[code.code, code.codeSystem, code.displayName, code.quantity && `${code.quantity.value} ${code.quantity.unit}`].filter(Boolean).join(' · ')}</PrivacyBlur>
                        {codePage ? <small>Pagina {codePage.page}</small> : null}
                    </li>;
                })}</ul> : null}
            </details>;
        })}
    </details>;
}
