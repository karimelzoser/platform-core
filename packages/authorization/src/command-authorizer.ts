import { approvalActionDigest, type ApprovalAction } from '@platform/contracts';
import { toOpaInput, type AuthorizationSubject } from './policy-input.js';
import type { OpaDecision } from './index.js';

export interface ApprovalEvidence {
  id: string;
  actionDigest: string;
  status: 'REQUESTED' | 'APPROVED' | 'REJECTED' | 'EXPIRED' | 'CANCELED' | 'EXECUTED' | 'FAILED';
  expiresAt: Date;
  /** Actor that requested the approval; only this actor may execute it. */
  requestedBy: string | null;
  /** Actor that decided the approval; the decider may never execute it. */
  decidedBy: string | null;
}

export interface DecisionClient {
  decide(input: Record<string, unknown>): Promise<OpaDecision>;
}

export type CommandAuthorization =
  | { kind: 'ALLOWED'; approvalId?: string }
  | { kind: 'APPROVAL_REQUIRED'; reason: string }
  | { kind: 'DENIED'; reason: string };

/**
 * The single authorization decision point for protected domain commands.
 * Callers must invoke it before opening the mutation transaction.
 */
export class CommandAuthorizer {
  public constructor(
    private readonly opa: DecisionClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  public async authorize(
    subject: AuthorizationSubject,
    action: ApprovalAction,
    approval?: ApprovalEvidence,
  ): Promise<CommandAuthorization> {
    if (subject.tenantId !== action.resource.tenantId)
      return { kind: 'DENIED', reason: 'tenant_mismatch' };
    if (!subject.permissions.includes(action.permission))
      return { kind: 'DENIED', reason: 'permission_missing' };

    const decision = await this.opa.decide(toOpaInput(subject, action));
    // requires_approval takes precedence over allow: a buggy or compromised
    // policy returning both must never skip the approval gate.
    if (!decision.requires_approval) {
      return decision.allow ? { kind: 'ALLOWED' } : { kind: 'DENIED', reason: decision.reason };
    }

    if (!approval) return { kind: 'APPROVAL_REQUIRED', reason: decision.reason };
    if (approval.status !== 'APPROVED') return { kind: 'DENIED', reason: 'approval_not_approved' };
    if (approval.expiresAt <= this.now()) return { kind: 'DENIED', reason: 'approval_expired' };
    // Two-person rule: the requester is the only permitted executor, and the
    // decider can never execute their own decision. Together with the
    // requester-bound digest this stops a co-requester or approver from
    // collapsing request/decide/execute into one person.
    if (approval.requestedBy === null || approval.requestedBy !== subject.id)
      return { kind: 'DENIED', reason: 'approval_requester_mismatch' };
    if (approval.decidedBy !== null && approval.decidedBy === subject.id)
      return { kind: 'DENIED', reason: 'approval_decider_cannot_execute' };
    if (approval.actionDigest !== approvalActionDigest(action, approval.requestedBy))
      return { kind: 'DENIED', reason: 'approval_digest_mismatch' };
    return { kind: 'ALLOWED', approvalId: approval.id };
  }
}
