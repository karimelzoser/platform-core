'use client';

import { useActionState } from 'react';
import {
  addTicketComment,
  assignTicket,
  setTicketResolution,
  setTicketSlaStatus,
  updateTicket,
  type TicketActionState,
} from '../actions';
import { useTranslations } from '../../i18n/client';
import { enumLabel } from '../../i18n/enums';
import type { MessageKey } from '../../i18n/messages';

const initialState: TicketActionState = {};

export function TicketMutationForms({
  ticket,
  permissions,
  assignees,
}: {
  ticket: {
    id: string;
    title: string;
    priority: string;
    status: string;
    assignedTo: string | null;
    slaPolicyId: string | null;
    slaPausedAt: string | null;
  };
  permissions: readonly string[];
  assignees: readonly {
    id: string;
    email: string | null;
    firstName: string | null;
    lastName: string | null;
  }[];
}) {
  const { locale, t } = useTranslations();
  const [updateState, updateAction] = useActionState(updateTicket, initialState);
  const [assignmentState, assignmentAction] = useActionState(assignTicket, initialState);
  const [resolutionState, resolutionAction] = useActionState(setTicketResolution, initialState);
  const [slaState, slaAction] = useActionState(setTicketSlaStatus, initialState);
  const [commentState, commentAction] = useActionState(addTicketComment, initialState);
  const resolve = ticket.status !== 'RESOLVED';
  const canUpdate = permissions.includes('tickets.update');
  const canAssign = permissions.includes('tickets.assign');
  const canResolve = permissions.includes('tickets.close');
  const hasSla = ticket.slaPolicyId !== null;
  const canManageSlaClock = canUpdate && hasSla && ['OPEN', 'PENDING'].includes(ticket.status);
  if (!canUpdate && !canAssign && !canResolve)
    return <p className="muted">{t('ticketDetail.readOnly')}</p>;

  return (
    <>
      {canUpdate ? (
        <section className="customer-card" aria-labelledby="ticket-update-heading">
          <h2 id="ticket-update-heading">{t('ticketDetail.details')}</h2>
          <form action={updateAction} className="customer-form">
            <input name="ticketId" type="hidden" value={ticket.id} readOnly />
            <label>
              {t('tickets.titleField')}
              <input defaultValue={ticket.title} maxLength={500} name="title" required />
            </label>
            <label>
              {t('common.priority')}
              <select defaultValue={ticket.priority} name="priority">
                {['LOW', 'NORMAL', 'HIGH', 'URGENT'].map((priority) => (
                  <option key={priority} value={priority}>
                    {enumLabel(locale, 'priority', priority)}
                  </option>
                ))}
              </select>
            </label>
            <button className="action" type="submit">
              {t('ticketDetail.saveDetails')}
            </button>
            <FormState state={updateState} successKey="ticketDetail.detailsSaved" />
          </form>
        </section>
      ) : null}

      {canAssign ? (
        <section className="customer-card" aria-labelledby="ticket-assignment-heading">
          <h2 id="ticket-assignment-heading">{t('ticketDetail.assignment')}</h2>
          <form action={assignmentAction} className="customer-form">
            <input name="ticketId" type="hidden" value={ticket.id} readOnly />
            <label>
              {t('ticketDetail.tenantMember')}
              <select defaultValue={ticket.assignedTo ?? ''} name="assigneeId">
                <option value="">{t('common.unassigned')}</option>
                {assignees.map((assignee) => (
                  <option key={assignee.id} value={assignee.id}>
                    {assigneeName(assignee)}
                  </option>
                ))}
              </select>
            </label>
            <p className="muted">{t('ticketDetail.membersNote')}</p>
            <button className="action" type="submit">
              {t('ticketDetail.saveAssignment')}
            </button>
            <FormState state={assignmentState} successKey="ticketDetail.assignmentSaved" />
          </form>
        </section>
      ) : null}

      {canResolve ? (
        <section className="customer-card" aria-labelledby="ticket-resolution-heading">
          <h2 id="ticket-resolution-heading">{t('ticketDetail.resolution')}</h2>
          <form action={resolutionAction} className="customer-form">
            <input name="ticketId" type="hidden" value={ticket.id} readOnly />
            <input name="status" type="hidden" value={resolve ? 'RESOLVED' : 'OPEN'} readOnly />
            <p className="muted">
              {resolve ? t('ticketDetail.resolveNote') : t('ticketDetail.reopenNote')}
            </p>
            <button className="action" type="submit">
              {resolve ? t('ticketDetail.resolve') : t('ticketDetail.reopen')}
            </button>
            <FormState state={resolutionState} successKey="ticketDetail.resolutionSaved" />
          </form>
        </section>
      ) : null}

      {canManageSlaClock ? (
        <section className="customer-card" aria-labelledby="ticket-sla-control-heading">
          <h2 id="ticket-sla-control-heading">{t('ticketDetail.slaClock')}</h2>
          <form action={slaAction} className="customer-form">
            <input name="ticketId" type="hidden" value={ticket.id} readOnly />
            <input
              name="status"
              type="hidden"
              value={ticket.slaPausedAt ? 'OPEN' : 'PENDING'}
              readOnly
            />
            <p className="muted">
              {ticket.slaPausedAt
                ? t('ticketDetail.slaPausedNote')
                : t('ticketDetail.slaPauseNote')}
            </p>
            <button className="action" type="submit">
              {ticket.slaPausedAt ? t('ticketDetail.resumeSla') : t('ticketDetail.pauseSla')}
            </button>
            <FormState state={slaState} successKey="ticketDetail.slaUpdated" />
          </form>
        </section>
      ) : null}

      {canUpdate ? (
        <section
          className="customer-card customer-card-wide"
          aria-labelledby="ticket-comment-heading"
        >
          <h2 id="ticket-comment-heading">{t('ticketDetail.addComment')}</h2>
          <form action={commentAction} className="customer-form">
            <input name="ticketId" type="hidden" value={ticket.id} readOnly />
            <label>
              {t('ticketDetail.note')}
              <textarea maxLength={20_000} name="body" required />
            </label>
            <label>
              {t('ticketDetail.visibility')}
              <select defaultValue="INTERNAL" name="visibility">
                {['INTERNAL', 'CUSTOMER_VISIBLE'].map((visibility) => (
                  <option key={visibility} value={visibility}>
                    {enumLabel(locale, 'ticketVisibility', visibility)}
                  </option>
                ))}
              </select>
            </label>
            <button className="action" type="submit">
              {t('ticketDetail.addComment')}
            </button>
            <FormState state={commentState} successKey="ticketDetail.commentRecorded" />
          </form>
        </section>
      ) : null}
    </>
  );
}

function assigneeName(assignee: {
  id: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
}): string {
  const fullName = [assignee.firstName, assignee.lastName].filter(Boolean).join(' ');
  return fullName || assignee.email || assignee.id;
}

function FormState({ state, successKey }: { state: TicketActionState; successKey: MessageKey }) {
  const { t } = useTranslations();
  if (state.error)
    return (
      <p className="form-error" role="alert">
        {state.error}
      </p>
    );
  if (state.completed)
    return (
      <p className="merge-success" role="status">
        {t(successKey)}
      </p>
    );
  return null;
}
