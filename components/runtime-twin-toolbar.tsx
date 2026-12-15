'use client';

/* WUL-676: local design comparison; never changes clinical state. */
import { useRuntimeTwinDesign } from './runtime-twin-design';
import styles from './runtime-twin-toolbar.module.css';

export function RuntimeTwinToolbar() {
    const { composition, setComposition } = useRuntimeTwinDesign();

    return (
        <aside className={styles.toolbar} aria-label="Confronto del prototipo" data-testid="runtime-twin-toolbar">
            <span className={styles.identity}><strong>MediFlow 0.8.6</strong><span>Studio di interfaccia · dati sintetici</span></span>
            <div className={styles.comparison} role="group" aria-label="Versione del design">
                <button type="button" aria-pressed={composition === 'workbench'} onClick={() => { setComposition('workbench'); }}>A · Postazione</button>
                <button type="button" aria-pressed={composition === 'stream'} onClick={() => { setComposition('stream'); }}>B · Diario</button>
            </div>
        </aside>
    );
}
