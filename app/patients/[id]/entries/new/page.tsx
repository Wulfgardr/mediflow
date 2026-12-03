import { redirect } from 'next/navigation';

export default async function NewEntryPage({ params }: { params: Promise<{ id: string }> }) {
    const { id } = await params;
    redirect(`/patients/${encodeURIComponent(id)}/modules?voce=nuova`);
}
