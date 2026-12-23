import Link from 'next/link';
import surface from '@/components/record-surface.module.css';

export default function NotFound() {
    return (
        <main className={surface.page}>
            <header className={surface.pageHeader}>
                <h1 className={surface.pageTitle}>Pagina non trovata</h1>
            </header>
            <Link href="/?area=turno" className="mf-button-secondary justify-self-start">Torna a Oggi</Link>
        </main>
    );
}
