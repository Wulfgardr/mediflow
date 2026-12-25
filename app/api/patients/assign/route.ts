import { assignPatientMemberships } from '@/lib/patient-membership-route';

export async function POST(request: Request) {
    return assignPatientMemberships(request);
}
