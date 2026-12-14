import { randomUUID } from 'node:crypto';
import { cookies } from 'next/headers';

/*
 * Authenticated export download. The browser never gets a public
 * link: this route forwards the signed-in session to the API, which
 * audits every download, and streams the JSON back as an attachment.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ exportId: string }> },
): Promise<Response> {
  const { exportId } = await params;
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) {
    return new Response('Sign in and select an organization first.', { status: 401 });
  }
  try {
    const response = await fetch(
      new URL(`/v1/governance/exports/${encodeURIComponent(exportId)}/download`, baseUrl),
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'x-tenant-id': tenantId,
          'x-correlation-id': randomUUID(),
          'idempotency-key': randomUUID(),
        },
      },
    );
    const body = (await response.json().catch(() => null)) as {
      result?: { document?: unknown; documentNote?: string };
      message?: string;
    } | null;
    if (!response.ok || !body?.result?.document) {
      return new Response(body?.result?.documentNote ?? body?.message ?? 'Download unavailable.', {
        status: response.ok ? 409 : response.status,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    return new Response(JSON.stringify(body.result.document, null, 2), {
      headers: {
        'content-disposition': 'attachment; filename="customer-export.json"',
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  } catch {
    return new Response('The platform API is unavailable.', { status: 503 });
  }
}
