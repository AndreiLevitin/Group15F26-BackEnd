// AB#123: the database refused the company view's read because the caller
// is not (or no longer) company staff. Thrown by company-risk-repository,
// turned into 403 by company-drivers-handler. Kept in its own file so the
// handler and its tests need no database client.
export class CompanyAccessDenied extends Error {
    constructor() {
        super('Company staff only.');
        this.name = 'CompanyAccessDenied';
    }
}
