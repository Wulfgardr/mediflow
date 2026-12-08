import { PDFDocument } from 'pdf-lib';
import { syntheticTaxCode } from '../../../patient-identity.test-support.ts';

export const CDA_CF = syntheticTaxCode(518);
export const CDA_NARRATIVE = 'Passo sintetico. Valore XQ-17. Data referto: 10/01/2025.';
export const CDA_SUBJECT = `<recordTarget><patientRole>
  <id root="2.16.840.1.113883.2.9.4.3.2" extension="${CDA_CF}"/>
  <patient><name><given>Ada</given><family>Sintetica</family></name></patient>
</patientRole></recordTarget>`;

export const CDA_SIGNED_FIRST_VERSION = `<id root="2.25.7001" extension="DOC-1"/><setId root="2.25.7001" extension="DOC-1"/>
  <versionNumber value="1"/><legalAuthenticator><time value="20240229"/><signatureCode code="S"/>
  <assignedEntity><id root="2.25.7002" extension="FIRMA-1"/></assignedEntity></legalAuthenticator>`;

export const CDA_XML = `<?xml version="1.0" encoding="UTF-8"?>
<ClinicalDocument xmlns="urn:hl7-org:v3">
  <typeId root="2.16.840.1.113883.1.3" extension="POCD_HD000040"/>
  <title>Relazione di prova</title>
  ${CDA_SUBJECT}
  <component><structuredBody><component><section>
    <title>Sezione principale</title>
    <text><paragraph>Passo <content>sintetico</content>. Valore XQ-17. Data referto: 10/01/2025.</paragraph></text>
    <entry><observation><code code="XQ-17" codeSystem="2.25.12345" displayName="Valore dimostrativo"/>
      <value code="ALT-9" codeSystem="2.25.12346"/></observation></entry>
    <component><section><title>Sezione interna</title><text>Passo interno &amp; prova.</text></section></component>
  </section></component></structuredBody></component>
</ClinicalDocument>`;

export async function syntheticCdaPdf(
    attachments: readonly (string | Uint8Array)[] = [CDA_XML],
    lines: readonly string[] = ['Referto di laboratorio', 'Data prelievo: 10/01/2025', 'Glucosio 110 mg/dL 70-99 H', CDA_NARRATIVE],
): Promise<Uint8Array<ArrayBuffer>> {
    const pdf = await PDFDocument.create({ updateMetadata: false });
    const page = pdf.addPage();
    for (const [index, line] of lines.entries()) page.drawText(line, { x: 30, y: 760 - 24 * index, size: 12 });
    for (const [index, attachment] of attachments.entries()) {
        await pdf.attach(typeof attachment === 'string' ? new TextEncoder().encode(attachment) : attachment, `parte-${index}.bin`);
    }
    return new Uint8Array(await pdf.save());
}
