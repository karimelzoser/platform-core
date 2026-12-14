/*
 * Plain words for approval actions, in English and Arabic. The API sends
 * codes such as "campaigns.campaign.launch"; people should never see those.
 * Unknown codes are humanised from their parts in English and shown as a
 * neutral word in Arabic, never raw. Arabic maps are typed
 * Record<keyof typeof EN, string>, so a missing translation is a compile
 * error (parity also asserted in approval-labels.test.ts).
 */

import type { Locale } from '../i18n/locale';
import { translate } from '../i18n/messages';

const ACTION_LABELS = {
  'campaigns.campaign.launch': 'Launch a campaign',
  'campaigns.campaign.pause': 'Pause a campaign',
  'campaigns.campaign.resume': 'Resume a campaign',
  'campaigns.campaign.cancel': 'Cancel a campaign',
  'crm.customer.merge': 'Merge two customers',
  'tickets.sla_policy.create': 'Create a reply-time policy',
  'tickets.sla_policy.archive': 'Archive a reply-time policy',
  'integrations.provider_action.request': 'Run a connected-service action',
  'integrations.connection.connect': 'Connect a service',
  'integrations.connection.disconnect': 'Disconnect a service',
  'integrations.connection.secret.rotate': 'Change a connection secret',
  'commerce.refund.issue': 'Refund an order',
  'commerce.order.cancellation.request': 'Cancel an order',
  'commerce.order.cancellation.review': 'Review an order cancellation',
  'commerce.order.modification.request': 'Change an order',
  'commerce.order.modification.review': 'Review an order change',
  'returns.request.review': 'Review a return',
  'returns.request.resolve': 'Resolve a return',
  'returns.exchange.create': 'Create an exchange',
  'returns.exchange.fulfill': 'Send an exchange',
  'returns.refund.reconcile': 'Check a return refund',
  'identity.organization.invitation.create': 'Invite a team member',
  'identity.organization.invitation.revoke': 'Cancel a team invitation',
  'identity.organization.member.roles.update': "Change a member's roles",
  'identity.organization.member.status.update': "Change a member's status",
  'identity.organization.role.delete': 'Delete a role',
  'identity.organization.security.update': 'Change sign-in security',
  'identity.organization.update': 'Change organization settings',
  'recovery.offer.create': 'Send a recovery offer',
  'recovery.attempt.reserve': 'Start a recovery attempt',
  'shipping.rescue.open': 'Open a delivery rescue',
  'shipping.rescue.update': 'Update a delivery rescue',
  'recovery.policy.upsert': 'Save a recovery policy',
  'returns.policy.upsert': 'Save a return policy',
  'returns.request.inspect': 'Save a return inspection',
  'identity.organization.role.create': 'Create a role',
  'identity.organization.role.update': 'Change a role',
  'commerce.order.provider.confirm': 'Confirm an order with the store',
  'commerce.order.provider.modify': 'Change an order with the store',
  'commerce.order.provider.cancel': 'Cancel an order with the store',
  'crm.customer.import': 'Import customers',
  'crm.customer.tag.assign_bulk': 'Tag many customers',
  'configuration.bundle.apply': 'Apply a setup version',
  'automation.automation.publish': 'Publish an automation',
} as const;

const STATUS_LABELS = {
  REQUESTED: 'Waiting for approval',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  EXPIRED: 'Expired',
  CONSUMED: 'Done',
  EXECUTED: 'Done',
} as const;

const RESOURCE_LABELS = {
  'campaigns.campaign': 'Campaign',
  campaign: 'Campaign',
  customer: 'Customer',
  'crm.customer': 'Customer',
  order: 'Order',
  ticket_sla_policy: 'Reply-time policy',
  connection: 'Connection',
  organization: 'Organization',
  member: 'Team member',
  role: 'Role',
  return_request: 'Return',
  'returns.request': 'Return',
  'returns.policy': 'Return policy',
  'recovery.policy': 'Recovery policy',
  'recovery.opportunity': 'Recovery',
  'commerce.order': 'Order',
  'identity.membership': 'Team member',
  'identity.role': 'Role',
  'identity.organization': 'Organization',
  'identity.organization_invitation': 'Team invitation',
  'configuration.bundle': 'Setup version',
  'automation.automation': 'Automation',
} as const;

const ACTION_LABELS_AR: Record<keyof typeof ACTION_LABELS, string> = {
  'campaigns.campaign.launch': 'إطلاق حملة',
  'campaigns.campaign.pause': 'إيقاف حملة مؤقتاً',
  'campaigns.campaign.resume': 'استئناف حملة',
  'campaigns.campaign.cancel': 'إلغاء حملة',
  'crm.customer.merge': 'دمج عميلين',
  'tickets.sla_policy.create': 'إنشاء سياسة مواعيد رد',
  'tickets.sla_policy.archive': 'أرشفة سياسة مواعيد رد',
  'integrations.provider_action.request': 'تنفيذ إجراء في خدمة مرتبطة',
  'integrations.connection.connect': 'ربط خدمة',
  'integrations.connection.disconnect': 'فصل خدمة',
  'integrations.connection.secret.rotate': 'تغيير سر الربط',
  'commerce.refund.issue': 'رد مبلغ طلب',
  'commerce.order.cancellation.request': 'إلغاء طلب',
  'commerce.order.cancellation.review': 'مراجعة إلغاء طلب',
  'commerce.order.modification.request': 'تعديل طلب',
  'commerce.order.modification.review': 'مراجعة تعديل طلب',
  'returns.request.review': 'مراجعة مرتجع',
  'returns.request.resolve': 'حل مرتجع',
  'returns.exchange.create': 'إنشاء استبدال',
  'returns.exchange.fulfill': 'إرسال استبدال',
  'returns.refund.reconcile': 'مراجعة رد مبلغ مرتجع',
  'identity.organization.invitation.create': 'دعوة عضو في الفريق',
  'identity.organization.invitation.revoke': 'إلغاء دعوة فريق',
  'identity.organization.member.roles.update': 'تغيير أدوار عضو',
  'identity.organization.member.status.update': 'تغيير حالة عضو',
  'identity.organization.role.delete': 'حذف دور',
  'identity.organization.security.update': 'تغيير أمان تسجيل الدخول',
  'identity.organization.update': 'تغيير إعدادات المؤسسة',
  'recovery.offer.create': 'إرسال عرض استرداد',
  'recovery.attempt.reserve': 'بدء محاولة استرداد',
  'shipping.rescue.open': 'فتح إنقاذ توصيل',
  'shipping.rescue.update': 'تحديث إنقاذ توصيل',
  'recovery.policy.upsert': 'حفظ سياسة استرداد',
  'returns.policy.upsert': 'حفظ سياسة مرتجعات',
  'returns.request.inspect': 'حفظ فحص مرتجع',
  'identity.organization.role.create': 'إنشاء دور',
  'identity.organization.role.update': 'تغيير دور',
  'commerce.order.provider.confirm': 'تأكيد طلب مع المتجر',
  'commerce.order.provider.modify': 'تعديل طلب مع المتجر',
  'commerce.order.provider.cancel': 'إلغاء طلب مع المتجر',
  'crm.customer.import': 'استيراد عملاء',
  'crm.customer.tag.assign_bulk': 'وسم عملاء كثيرين',
  'configuration.bundle.apply': 'تطبيق نسخة إعداد',
  'automation.automation.publish': 'نشر أتمتة',
};

const STATUS_LABELS_AR: Record<keyof typeof STATUS_LABELS, string> = {
  REQUESTED: 'بانتظار الموافقة',
  APPROVED: 'تمت الموافقة',
  REJECTED: 'مرفوض',
  EXPIRED: 'منتهي',
  CONSUMED: 'تم',
  EXECUTED: 'تم',
};

const RESOURCE_LABELS_AR: Record<keyof typeof RESOURCE_LABELS, string> = {
  'campaigns.campaign': 'حملة',
  campaign: 'حملة',
  customer: 'عميل',
  'crm.customer': 'عميل',
  order: 'طلب',
  ticket_sla_policy: 'سياسة مواعيد رد',
  connection: 'ربط',
  organization: 'مؤسسة',
  member: 'عضو في الفريق',
  role: 'دور',
  return_request: 'مرتجع',
  'returns.request': 'مرتجع',
  'returns.policy': 'سياسة مرتجعات',
  'recovery.policy': 'سياسة استرداد',
  'recovery.opportunity': 'استرداد',
  'commerce.order': 'طلب',
  'identity.membership': 'عضو في الفريق',
  'identity.role': 'دور',
  'identity.organization': 'مؤسسة',
  'identity.organization_invitation': 'دعوة فريق',
  'configuration.bundle': 'نسخة إعداد',
  'automation.automation': 'أتمتة',
};

export function approvalActionLabel(action: string, locale: Locale = 'en'): string {
  const labels: Record<string, string> = locale === 'ar' ? ACTION_LABELS_AR : ACTION_LABELS;
  return labels[action] ?? unknownLabel(action, locale, 'approvals.action.unknown');
}

export function approvalStatusLabel(status: string, locale: Locale = 'en'): string {
  const labels: Record<string, string> = locale === 'ar' ? STATUS_LABELS_AR : STATUS_LABELS;
  return labels[status] ?? unknownLabel(status, locale, 'approvals.resource.unknown');
}

export function approvalResourceLabel(resourceType: string, locale: Locale = 'en'): string {
  const labels: Record<string, string> = locale === 'ar' ? RESOURCE_LABELS_AR : RESOURCE_LABELS;
  return labels[resourceType] ?? unknownLabel(resourceType, locale, 'approvals.resource.unknown');
}

function unknownLabel(
  code: string,
  locale: Locale,
  key: 'approvals.action.unknown' | 'approvals.resource.unknown',
): string {
  return locale === 'ar' ? translate(locale, key) : humanise(code);
}

/** "campaigns.campaign.launch" -> "Campaigns campaign launch" (words, not a code). */
export function humanise(code: string): string {
  const words = code
    .split(/[._-]+/u)
    .map((word) => word.trim().toLowerCase())
    .filter(Boolean);
  const [first, ...rest] = words;
  if (!first) return 'Action';
  return [first.charAt(0).toUpperCase() + first.slice(1), ...rest].join(' ');
}

/** Exposed for the parity test only. */
export const approvalLabelMaps = {
  actions: { en: ACTION_LABELS, ar: ACTION_LABELS_AR },
  statuses: { en: STATUS_LABELS, ar: STATUS_LABELS_AR },
  resources: { en: RESOURCE_LABELS, ar: RESOURCE_LABELS_AR },
} as const;
