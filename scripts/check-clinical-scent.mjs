import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { checkDashCopy, readDashCopy } from './clinical-copy-dash.mjs';

export const surfaces = {
    'Home e scheda': [
        'app/page.tsx',
        'app/patients/[id]/page.tsx',
        'app/patients/[id]/modules/page.tsx',
        'components/kree8/areas/incarico-area.tsx',
        'components/kree8/areas/real-patient-area.tsx',
        'components/patient-synoptic-sheet.tsx',
        'components/patient-clinical-signals.tsx',
    ],
    'Testata e ricerca': [
        'components/runtime-twin-workspace.tsx',
        'components/kree8/kree8-workspace-shell.tsx',
        'components/kree8/kree8-command-center.tsx',
        'components/kree8/kree8-clinical-cockpit.tsx',
        'components/patient-header-identity.tsx',
        'components/patient-header-actions.tsx',
        'components/privacy-mode-toggle.tsx',
        'components/desktop-chat-consent.tsx',
    ],
    Diario: [
        'app/diary/page.tsx',
        'components/kree8/areas/diario-area.tsx',
        'components/sheet-diary-reading.tsx',
        'components/timeline.tsx',
        'components/timeline-entry-card.tsx',
        'components/patient-entry-revisions.tsx',
    ],
    Terapie: [
        'components/therapy-manager.tsx',
        'components/drug-autocomplete.tsx',
        'components/treatment-reasoning-panel.tsx',
    ],
    'Esami e prestazioni': [
        'components/attention-group.tsx',
        'components/observation-manager.tsx',
        'components/service-prescription-manager.tsx',
        'components/prosthetic-prescription-manager.tsx',
    ],
    Documenti: [
        'components/document-upload.tsx',
        'components/document-viewer.tsx',
        'components/kree8/areas/live-document-review-area.tsx',
        'components/document-insights-panel.tsx',
        'components/document-decision-review-card.tsx',
        'components/patient-review-queue-summary.tsx',
        'lib/domain/documents/patient-review-queue-summary.ts',
    ],
    'Da decidere': [
        'app/da-decidere/da-decidere.tsx',
        'app/da-decidere/day-session.tsx',
        'app/da-decidere/visit-queue.tsx',
        'components/dossier-import-panel.tsx',
    ],
    Agenda: ['components/kree8/areas/turno-area.tsx', 'components/kree8/cockpit-shared.tsx'],
    Repertori: [
        'components/kree8/areas/repertori-area.tsx',
        'components/settings/aifa-catalog-quick-update.tsx',
        'components/settings/aifa-remote-notice.tsx',
    ],
    Scale: [
        'app/scales/page.tsx',
        'app/patients/[id]/scales/page.tsx',
        'app/patients/[id]/scales/[scaleId]/page.tsx',
        'components/scale-engine.tsx',
    ],
    Analisi: ['app/analytics/page.tsx'],
};

const jargon = /\b(?:home[ -]?base|nod[oi]|payload|manifests?|leases?|endpoints?|runtime|tokens?|cache|database|backend|frontend|snapshots?|pipeline|checksum|hash|host|MCP|API|UUID|SQL(?:ite)?|DB|JSON|SHA-?256|HMAC|JWT|ID)\b/giu;
const copyFields = new Set(['aria-label', 'aria-description', 'aria-valuetext', 'alt', 'title', 'placeholder', 'label', 'name', 'sub', 'actionLabel', 'age', 'hint', 'detail', 'summary', 'message', 'description', 'meta', 'body', 'action', 'confirmLabel', 'cancelLabel']);
const exceptions = [
    { file: 'components/therapy-manager.tsx', text: 'ID richiesta ritirato. Una richiesta tardiva su questo ID non può registrare la modifica.', reason: 'Ricevuta dopo il ritiro di una richiesta, verificata da therapy-status-confirmation.spec.ts.' },
    { file: 'components/dossier-import-panel.tsx', text: 'Facoltativo: un’estrazione preparata (file .json della skill di importazione) propone per ogni documento identità, fatti clinici e una sintesi. MediFlow abbina i documenti per impronta dei byte e cerca ogni citazione nel proprio testo: ciò che non trova resta da decidere.', reason: 'Estensione del file accettato nel passaggio facoltativo di importazione.' },
];

export function clinicalCopy(file, source) {
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const options = { noLib: true, noResolve: true, types: [] };
    const checker = ts.createProgram([file], options, { ...ts.createCompilerHost(options), getSourceFile: name => name === file ? ast : undefined }).getTypeChecker();
    const rows = new Map();
    const visited = new Set();

    function literal(node) {
        const text = node.text.replace(/\s+/gu, ' ').trim();
        if (text) rows.set(node.pos, { file, line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1, text });
    }

    function readCopy(node) {
        if (!node || visited.has(node)) return;
        visited.add(node);
        if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) literal(node);
        else if (ts.isJsxExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) readCopy(node.expression);
        else if (ts.isIdentifier(node)) readCopy(checker.getSymbolAtLocation(node)?.valueDeclaration?.initializer);
        else if (ts.isConditionalExpression(node)) { readCopy(node.whenTrue); readCopy(node.whenFalse); }
        else if (ts.isBinaryExpression(node)) {
            const operator = node.operatorToken.kind;
            if ([ts.SyntaxKind.PlusToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(operator)) readCopy(node.left);
            if ([ts.SyntaxKind.PlusToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(operator)) readCopy(node.right);
        } else if (ts.isTemplateExpression(node)) {
            literal(node.head);
            for (const span of node.templateSpans) { readCopy(span.expression); literal(span.literal); }
        } else if (ts.isCallExpression(node) && ['formatCountLabel', 'formatCatalogCount'].includes(node.expression.getText(ast))) {
            for (const unit of node.arguments.slice(1, 3)) readCopy(unit);
        }
    }

    function visit(node) {
        if (ts.isJsxSelfClosingElement(node) || ts.isJsxElement(node)) {
            const element = ts.isJsxElement(node) ? node.openingElement : node;
            const attrs = element.attributes.properties;
            if (attrs.some(a => ts.isJsxAttribute(a) && a.name.text === 'hidden' && (!a.initializer || a.initializer.expression?.kind === ts.SyntaxKind.TrueKeyword))) return;
            const mayOpen = attrs.some(a => ts.isJsxSpreadAttribute(a) || ['defaultOpen', 'open'].includes(a.name.text) && a.initializer?.expression?.kind !== ts.SyntaxKind.FalseKeyword);
            if (ts.isJsxElement(node) && ['details', 'Disclosure'].includes(element.tagName.getText(ast)) && !mayOpen) {
                visit(element);
                for (const child of node.children) if (ts.isJsxElement(child) && child.openingElement.tagName.getText(ast) === 'summary') visit(child);
                return;
            }
        }
        if (ts.isJsxText(node) || ts.isJsxExpression(node) && !ts.isJsxAttribute(node.parent)) readCopy(node);
        if (ts.isJsxAttribute(node) && node.name.text !== 'name' && copyFields.has(node.name.text)) readCopy(node.initializer);
        if (ts.isPropertyAssignment(node) && copyFields.has(node.name.text)) readCopy(node.initializer);
        ts.forEachChild(node, visit);
    }
    visit(ast);
    return [...rows.values()];
}

export function checkClinicalScent(rows, allowed = exceptions) {
    const findings = rows.flatMap(row => {
        const terms = [...row.text.matchAll(jargon)].map(match => match[0]);
        return terms.length ? [{ ...row, terms }] : [];
    });
    const remaining = new Set(allowed);
    const violations = findings.filter(row => {
        const entry = [...remaining].find(item => item.file === row.file && item.text === row.text);
        if (!entry) return true;
        remaining.delete(entry);
        return false;
    });
    return { findings, violations, stale: [...remaining] };
}

if (import.meta.main) {
    const rows = Object.entries(surfaces).flatMap(([surface, files]) => files.flatMap(file => clinicalCopy(file, readFileSync(file, 'utf8')).map(row => ({ ...row, surface }))));
    const result = checkClinicalScent(rows);
    const dashBaseline = JSON.parse(readFileSync(new URL('./clinical-copy-dash-baseline.json', import.meta.url), 'utf8'));
    const dashCopy = checkDashCopy(readDashCopy(fileURLToPath(new URL('..', import.meta.url)), Object.values(surfaces).flat()), dashBaseline);
    if (process.argv.includes('--json')) console.log(JSON.stringify({ files: Object.values(surfaces).flat().length, labels: rows.length, ...result, dashCopy }, null, 2));
    else {
        for (const row of result.violations) console.error(`${row.file}:${row.line} ${row.terms.join(', ')} | ${row.text}`);
        for (const entry of result.stale) console.error(`Remove unused clinical copy exception: ${entry.file} | ${entry.text}`);
        for (const row of dashCopy.violations) console.error(`CLINICAL_COPY_EM_DASH: ${row.file}:${row.line}. Sostituisci il trattino lungo.`);
        for (const row of dashCopy.stale) console.error(`CLINICAL_COPY_STALE_BASELINE: rimuovi l’eccezione di ${row.file} per ${JSON.stringify(row.text)}.`);
        console.log(`${rows.length} clinical copy fragments, ${result.violations.length} unapproved technical labels, ${result.stale.length} unused exceptions.`);
    }
    if (result.violations.length || result.stale.length || dashCopy.violations.length || dashCopy.stale.length) process.exitCode = 1;
}
