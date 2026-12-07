// Which browser pages may call the API (AB#125). Native apps send no Origin
// header and are not affected by any of this.
//
// Always allowed: the local Expo web dev server. Also allowed: the web
// origins listed in the CORS_ALLOWED_ORIGINS environment variable (Vercel),
// comma separated, for example "https://company.example.com". Each entry
// must be a bare origin: https (http only for localhost or 127.0.0.1), no path, no
// trailing slash, no wildcard. Anything else is ignored with a warning, so
// a typo never opens the API to every site.
const developmentOrigins = ['http://localhost:8081', 'http://127.0.0.1:8081'];
const allowedMethods = new Set(['GET', 'POST']);
const allowedHeaders = new Set(['authorization', 'content-type', 'accept']);
// Browsers may reuse an allowed preflight answer for this long (seconds).
const preflightMaxAgeSeconds = '600';

/** The web origins a CORS_ALLOWED_ORIGINS value allows, plus the dev origins. */
export function parseAllowedOrigins(value: string | undefined): Set<string> {
    const origins = new Set(developmentOrigins);
    for (const entry of (value ?? '').split(',').map(part => part.trim()).filter(Boolean)) {
        let url: URL | null = null;
        try { url = new URL(entry); } catch { /* not a URL */ }
        const local = url !== null && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
        const valid = url !== null && url.origin === entry && !entry.includes('*') &&
            (url.protocol === 'https:' || (url.protocol === 'http:' && local));
        if (valid) origins.add(entry);
        else console.warn(`CORS_ALLOWED_ORIGINS: ignoring "${entry}" (expected a bare https origin like https://app.example.com).`);
    }
    return origins;
}

// Read on each request (and parsed only when it changes), so a new value
// set in Vercel applies with the next deployment and tests can set it.
let parsed: { source: string | undefined; origins: Set<string> } | null = null;
function allowedOrigins(): Set<string> {
    const source = process.env.CORS_ALLOWED_ORIGINS;
    if (parsed === null || parsed.source !== source) parsed = { source, origins: parseAllowedOrigins(source) };
    return parsed.origins;
}

function corsHeaders(request: Request): Headers {
    const headers = new Headers({
        'Cache-Control': 'no-store',
        Vary: 'Origin',
    });
    const origin = request.headers.get('Origin');
    if (origin && allowedOrigins().has(origin)) {
        headers.set('Access-Control-Allow-Origin', origin);
        headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept');
    }
    return headers;
}

export function preflight(request: Request): Response {
    const origin = request.headers.get('Origin');
    const method = request.headers.get('Access-Control-Request-Method');
    const requestedHeaders = (
        request.headers.get('Access-Control-Request-Headers') ?? ''
    ).split(',').map(value => value.trim().toLowerCase()).filter(Boolean);

    const allowed = origin !== null && allowedOrigins().has(origin) &&
        method !== null && allowedMethods.has(method) &&
        requestedHeaders.every(header => allowedHeaders.has(header));

    const headers = corsHeaders(request);
    if (allowed) headers.set('Access-Control-Max-Age', preflightMaxAgeSeconds);
    return new Response(null, { status: allowed ? 204 : 403, headers });
}

type Handler = (request: Request) => Promise<Response> | Response;

export function withCors(handler: Handler): Handler {
    return async request => {
        if (request.method === 'OPTIONS') return preflight(request);
        const origin = request.headers.get('Origin');
        if (origin && !allowedOrigins().has(origin)) {
            return Response.json(
                { error: 'origin_not_allowed' },
                { status: 403, headers: corsHeaders(request) },
            );
        }

        const response = await handler(request);
        const headers = new Headers(response.headers);
        headers.append('Vary', 'Origin');
        headers.set('Cache-Control', 'no-store');
        if (origin) headers.set('Access-Control-Allow-Origin', origin);

        return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers,
        });
    };
}
