import { createUserClient } from '../lib/supabase.js';
import type { TripAccess } from '../types/auth.js';

// AB#123: the company view's reads, with the caller's own token. The
// database decides access (database/017): only company staff get an
// answer, and only the weekly averages and driver names the view needs.
// The handler also checks staff first and refuses anyone else.

// Defined with the handler so its tests need no database client.
import { CompanyAccessDenied } from '../services/company-drivers-handler.ts';

/**
 * Membership is set in the database only. Same RPC as AB#129's
 * isCompanyStaff (PR #38, not merged): kept here so this works on main.
 * Once AB#129 merges, swap this for its import.
 */
export async function isCompanyStaff(access: TripAccess): Promise<boolean> {
    const { data, error } = await createUserClient(access.accessToken).rpc('is_company_staff');
    if (error || typeof data !== 'boolean') throw new Error('Could not check company access.');
    return data;
}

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
