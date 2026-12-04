import { createUserClient } from '../lib/supabase.js';
import type { TripAccess } from '../types/auth.js';

// AB#123: the company view's reads, with the caller's own token. The
// database decides access (database/018): only company staff get an
// answer, and only the weekly averages and driver names the view needs.
// The handler also checks staff first (AB#129's isCompanyStaff) and
// refuses anyone else.

// Defined with the handler so its tests need no database client.
import { CompanyAccessDenied } from '../services/company-drivers-handler.ts';

/**
 * Weekly averages with a scored trip, and driver profiles, in one read.
 * One JSON value comes back, so no row limit can cut the list short.
 */
export async function findCompanyRiskData(
    access: TripAccess,
    filter: { since?: string; driverId?: string },
): Promise<unknown> {
    const { data, error } = await createUserClient(access.accessToken).rpc('company_driver_risk_data', {
        p_since: filter.since ?? null,
        p_driver_id: filter.driverId ?? null,
    });
    // 42501: no longer staff (removed since the check). Refused, not unavailable.
    if (error?.code === '42501') throw new CompanyAccessDenied();
    if (error) throw new Error('Could not read company driver risk.');
    return data;
}
