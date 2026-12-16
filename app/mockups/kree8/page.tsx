'use client';


import { Kree8ClinicalCockpit } from '@/components/kree8/kree8-clinical-cockpit';
import { PrivacyProvider } from '@/components/privacy-provider';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';

export default function Kree8ReviewPage() {
  return <PrivacyProvider><ConfirmProvider><Kree8ClinicalCockpit surface="review" /></ConfirmProvider></PrivacyProvider>;
}
