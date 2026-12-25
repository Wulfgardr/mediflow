import { sourceVariableDeclaration } from '../scripts/test-support/source-structure.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
const upload = () => readFile('components/document-upload.tsx', 'utf8');

test('document upload excludes generative synthesis UI and routes', async () => {
    const source = await upload();
    assert.doesNotMatch(source, /DocumentSynthesisFabricReviewCard|AI_DOCUMENT_SYNTHESIS_KILL_SWITCH_KEY|document-synthesis/u);
});

test('initial list errors, refresh errors and empty state are distinct; retry is a real scoped read', async () => {
    const source = await upload();
    assert.match(source, /db\.attachments\.query\(\{ patientId, metadataOnly: true \}\)\.toArray\(\{ signal: db\.getSessionReadSignal\(\) \}\)/u);
    assert.doesNotMatch(source, /db\.attachments\.filter/u);
    assert.match(source, /useLiveQueryState/u);
    assert.match(source, /const currentAttachments = listError \? undefined : attachments/u);
    assert.match(source, /Elenco documenti non disponibile/u);
    assert.match(source, /onClick=\{refreshAttachments\} disabled=\{listLoading\}>Riprova elenco/u);
    assert.match(source, /currentAttachments\?\.length === 0 && !listLoading/u);
    assert.match(source, /listLoading \? 'Caricamento documenti…'/u);
    assert.match(source, /Estrazione da rivedere · esito non confermato/u);
    assert.match(source, /Un errore di rete o di sessione non indica necessariamente che l’estrazione locale non sia supportata/u);
});

test('the persisted attachment writer is behind the single-flight queue, not an extraction or synthesis event', async () => {
    const source = await upload();
    assert.match(source, /createDocumentUploadQueue<File>/u);
    assert.match(source, /persist: \(file, data\) => \{[\s\S]*?return db\.attachments\.add\([\s\S]*?\{ attachmentCollection \}\)/u);
    assert.match(source, /holds: \(error\) => error instanceof AttachmentCollectionChangedError/u);
    assert.match(source, /onDrop, disabled: isProcessing, maxFiles: 10, maxSize: 25 \* 1024 \* 1024/u);
    assert.match(source, /const task = uploadQueue.start\(acceptedFiles\)/u);
    const onDrop = source.slice(source.indexOf('const onDrop ='), source.indexOf('const { getRootProps'));
    assert.doesNotMatch(onDrop, /requestAnyDoc|controller\.run|synthesis|\.patients\.|\.insights\./u);
    assert.match(source, /Interrompi coda/u);
    assert.match(source, /Un file già inviato può essere salvato/u);
    assert.match(source, /unconfirmed\.length/u);
});

test('source views retire on identity, security lock and full navigation, without claiming write rollback', async () => {
    const source = await upload();
    assert.match(source, /isLocked \|\| !isAuthenticated \|\| authRecoveryState !== 'ready'/u);
    assert.match(source, /JSON.stringify\(\[props.patientId, user\?\.id\]\)/u);
    assert.match(source, /window.addEventListener\('pagehide', retireDocument\)/u);
    assert.match(source, /window.removeEventListener\('pagehide', retireDocument\)/u);
    assert.match(source, /uploadQueue.cancel\(\)/u);
    assert.match(source, /activeExtraction.current\?\.controller.abort\(\)/u);
    assert.match(source, /activeDelete.current = null/u);
    assert.match(source, /const viewingFile = currentAttachments\?\.find/u);
});

test('delete confirmation is fenced and failures remain visible; only successful deletion clears source state', async () => {
    const source = await upload();
    const body = sourceVariableDeclaration(source, 'handleDelete');
    const orderedSteps = [
        'if (activeDelete.current) return;',
        'activeDelete.current = operation;',
        'const attachmentPrecondition = captureAttachmentWritePrecondition(file);',
        'const attachmentCollection = AttachmentCollectionView.capture(patientId, currentAttachments);',
        'await confirm(',
        'if (!confirmed || activeDelete.current !== operation) return;',
        'await db.attachments.delete(file.id, { attachmentPrecondition, attachmentCollection, reopens });',
        'if (activeDelete.current !== operation) return;',
        'setLocalExtraction((value)',
        'setViewingId((value)',
        '} catch (error) {',
        'error instanceof AttachmentCollectionChangedError',
        'setDeleteChangedId(file.id); refreshAttachments();',
        '} else if (activeDelete.current === operation) setDeleteErrorId(file.id);',
        '} finally {',
    ];
    let previous = -1;
    for (const step of orderedSteps) {
        const position = body.indexOf(step);
        assert.ok(position > previous, `delete step must exist in order: ${step}`);
        previous = position;
    }
    assert.equal((body.match(/captureAttachmentWritePrecondition\(file\)/gu) ?? []).length, 1);
    assert.equal((body.match(/db\.attachments\.delete\(/gu) ?? []).length, 1);
    assert.doesNotMatch(body, /db\.attachments\.(get|query)|fetch\(/u);
    const failureAndCleanup = body.slice(body.indexOf('} catch (error) {'));
    assert.doesNotMatch(failureAndCleanup, /setLocalExtraction|setViewingId/u);
    assert.match(failureAndCleanup, /if \(activeDelete.current === operation\) \{ activeDelete.current = null; setDeletingId\(null\); \}/u);
    assert.match(source, /Eliminazione non confermata/u);
    assert.doesNotMatch(source, /console\.(log|error)|showToast/u);
});
