import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { AppShell } from './app-shell';
import { identityRequest } from './identity-api';
import { directionFor, type Locale } from './i18n/locale';
import { getLocale } from './i18n/server';
import { translate } from './i18n/messages';
import './styles.css';
import './design-system.css';
import './identity.css';
import './app-shell.css';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getLocale();
  return {
    title: translate(locale, 'shell.brand'),
    description: translate(locale, 'home.intro'),
  };
}

interface OrganizationList {
  items: readonly { id: string; name: string }[];
}

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const session = await loadSession();
  return (
    <html lang={session.locale} dir={directionFor(session.locale)}>
      <body>
        <AppShell
          locale={session.locale}
          signedIn={session.signedIn}
          organizationName={session.organizationName}
          userLabel={session.userLabel}
          showAdmin={session.showAdmin}
          showGovernance={session.showGovernance}
        >
          {children}
        </AppShell>
      </body>
    </html>
  );
}

/*
 * Session context for the shell, from what already exists: the access-token
 * cookie (signed in or not), the tenant cookie + organizations list (current
 * organization name), and the ID token display claims (name/email only,
 * never used for authorization). Every lookup fails soft to no label so
 * signed-out and preview pages still render.
 */
async function loadSession(): Promise<{
  locale: Locale;
  signedIn: boolean;
  organizationName: string | null;
  userLabel: string | null;
  showAdmin: boolean;
  showGovernance: boolean;
}> {
  const store = await cookies();
  const signedIn = Boolean(store.get('platform_access_token')?.value);
  if (!signedIn)
    return {
      locale: await getLocale(),
      signedIn,
      organizationName: null,
      userLabel: null,
      showAdmin: false,
      showGovernance: false,
    };

  const tenantId = store.get('platform_tenant_id')?.value;
  let organizationName: string | null = null;
  let showAdmin = false;
  let showGovernance = false;
  if (tenantId) {
    const [organizations, session] = await Promise.all([
      identityRequest<OrganizationList>('/v1/identity/organizations', { tenant: false }),
      identityRequest<{ permissions: readonly string[] }>('/v1/session'),
    ]);
    if (organizations.kind === 'success') {
      organizationName =
        organizations.data.items.find((item) => item.id === tenantId)?.name ?? null;
    }
    // The Admin link exists only for roles that may read it; the API
    // still enforces admin.settings.read on every admin request.
    if (session.kind === 'success') {
      showAdmin = session.data.permissions.includes('admin.settings.read');
      showGovernance = session.data.permissions.includes('governance.read');
    }
  }
  return {
    locale: await getLocale(),
    signedIn,
    organizationName,
    userLabel: displayNameFromIdToken(store.get('platform_id_token')?.value),
    showAdmin,
    showGovernance,
  };
}

function displayNameFromIdToken(token: string | undefined): string | null {
  const encoded = token?.split('.')[1];
  if (!encoded) return null;
  try {
    const claims = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      name?: unknown;
      email?: unknown;
      preferred_username?: unknown;
    };
    for (const value of [claims.name, claims.email, claims.preferred_username]) {
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return null;
  } catch {
    return null;
  }
}
