import { EmptyState, PageShell } from '../ui-primitives';

export default function CampaignsLoading() {
  return (
    <PageShell aria-busy="true" aria-label="Loading campaigns">
      <EmptyState title="Loading campaigns" description="Fetching audiences and campaign runs…" />
    </PageShell>
  );
}
