import type { Metadata } from 'next';
import {
  EmptyState,
  PageHeader,
  PageShell,
  Stack,
  StatusBadge,
  SurfaceCard,
} from '../ui-primitives';
import { identityRequest } from '../identity-api';
import type { MessageKey } from '../i18n/messages';
import { getTranslations } from '../i18n/server';
import { selectOrganization } from './actions';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('organizations.title')} | ${t('shell.brand')}` };
}

interface OrganizationList {
  items: readonly {
    id: string;
    name: string;
    slug: string;
    membershipId: string;
    roleCodes: readonly string[];
  }[];
}

interface PageProps {
  searchParams: Promise<{ message?: string }>;
}

export default async function OrganizationsPage({ searchParams }: PageProps) {
  const { message } = await searchParams;
  const { t } = await getTranslations();
  const result = await loadOrganizations();
  const messageKey: MessageKey | null =
    message === 'choose'
      ? 'organizations.message.choose'
      : message === 'verify_failed'
        ? 'organizations.message.verifyFailed'
        : message === 'not_active'
          ? 'organizations.message.notActive'
          : null;

  return (
    <PageShell aria-labelledby="organizations-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('organizations.eyebrow')}
          title={<span id="organizations-title">{t('organizations.title')}</span>}
          description={t('organizations.description')}
          actions={
            <a className="ds-button ds-button--primary" href="/organizations/new">
              {t('organizations.new')}
            </a>
          }
        />
        {messageKey ? (
          <div className="identity-notice" role="status">
            {t(messageKey)}
          </div>
        ) : null}
        <OrganizationContent result={result} t={t} />
      </Stack>
    </PageShell>
  );
}

function OrganizationContent({
  result,
  t,
}: {
  result: Awaited<ReturnType<typeof loadOrganizations>>;
  t: Awaited<ReturnType<typeof getTranslations>>['t'];
}) {
  if (result.kind === 'authentication_required') {
    return (
      <EmptyState
        title={t('organizations.signInTitle')}
        description={t('organizations.signInDescription')}
      />
    );
  }
  if (result.kind === 'configuration_error') {
    return (
      <EmptyState
        title={t('organizations.notConfiguredTitle')}
        description={t('organizations.notConfiguredDescription')}
      />
    );
  }
  if (result.kind === 'error') {
    return (
      <EmptyState
        title={t('organizations.loadFailedTitle')}
        description={t('common.unavailableNow')}
      />
    );
  }
  if (result.kind !== 'success') {
    return <EmptyState title={t('organizations.loadFailedTitle')} />;
  }
  if (result.data.items.length === 0) {
    return (
      <EmptyState
        title={t('organizations.emptyTitle')}
        description={t('organizations.emptyDescription')}
        action={
          <a className="ds-button ds-button--primary" href="/organizations/new">
            {t('organizations.create')}
          </a>
        }
      />
    );
  }

  return (
    <div className="identity-grid" aria-label={t('organizations.available')}>
      {result.data.items.map((organization) => (
        <SurfaceCard key={organization.id} className="identity-organization-card">
          <Stack gap="compact">
            <div className="identity-card-heading">
              <div>
                <h2>{organization.name}</h2>
                <p className="identity-muted">
                  <bdi>{organization.slug}</bdi>
                </p>
              </div>
              <StatusBadge tone="success">{t('common.active')}</StatusBadge>
            </div>
            <div className="identity-role-list" aria-label={t('organizations.roles')}>
              {organization.roleCodes.map((role) => (
                <StatusBadge key={role} tone="info">
                  {role}
                </StatusBadge>
              ))}
            </div>
            <form action={selectOrganization}>
              <input name="organizationId" type="hidden" value={organization.id} />
              <button className="ds-button ds-button--primary" type="submit">
                {t('organizations.openWorkspace')}
              </button>
            </form>
          </Stack>
        </SurfaceCard>
      ))}
    </div>
  );
}

async function loadOrganizations() {
  return identityRequest<OrganizationList>('/v1/identity/organizations', {
    tenant: false,
  });
}
