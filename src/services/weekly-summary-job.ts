export type WeeklySummaryJobResult = {
    weekStart: string;
    weekEnd: string;
    generatedCount: number;
    timeZone: 'America/Toronto';
};

type GenerateSummaries = () => Promise<WeeklySummaryJobResult>;

export function createWeeklySummaryJobHandler(
    generate: GenerateSummaries,
    readSecret: () => string | undefined = () => process.env.CRON_SECRET,
) {
    return async function GET(request: Request): Promise<Response> {
        const headers = { 'Cache-Control': 'no-store' };
        const secret = readSecret();
        if (!secret || request.headers.get('Authorization') !== `Bearer ${secret}`) {
            return Response.json({ error: 'unauthorized' }, { status: 401, headers });
        }

        try {
            const result = await generate();
            return Response.json(result, { headers });
        } catch {
            console.error('Weekly summary generation failed.');
            return Response.json(
                { error: 'weekly_summary_unavailable' },
                { status: 503, headers },
            );
        }
    };
}
