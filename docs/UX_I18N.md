# UX / i18n — Arabic and English

Queue item 18 (full product UX closure), increments 1–8: real Arabic i18n
foundation + shell/core surfaces (1), admin/sales/campaigns (2),
recovery/returns (3), governance/onboarding/developers (4),
automations/team/configuration (5), billing/knowledge/custom-data (6),
operators/settings/orders/shipping (7), and the final sweep (8): analytics,
customer detail/new/bulk-tag/import/merge, inbox conversation/templates,
organizations/new, segments, integrations, ticket detail, and the
`[surface]` placeholder. **Every `.tsx` surface is now migrated** (gate
asserts coverage). Before increment 1 the language toggle
only flipped `dir`; all text stayed English and SSR always rendered
`<html lang="en" dir="ltr">`.

## How it works

- **Catalog:** `apps/web/app/i18n/messages.ts` — hand-rolled typed catalog, no
  new dependency. English defines the keys; Arabic is
  `Record<MessageKey, string>`, so a missing Arabic string is a compile
  error. `messages.test.ts` also enforces key parity, placeholder sanity,
  and that Arabic values contain Arabic script (not copied English).
  2,629 keys after increment 8 (2,181 after increment 7), plus 72 approval
  action/status/resource labels in
  `apps/web/app/approvals/approval-labels.ts` (same typed-parity pattern).
- **Interpolation / plurals:** `{name}` placeholders; numeric params are
  locale-formatted automatically. Pluralised strings use
  `.one`/`.other` suffixes selected by `Intl.PluralRules`
  (`translatePlural`), so Arabic word-forms ("رسالة واحدة") work.
- **Locale resolution** (`app/i18n/locale.ts`, `app/i18n/server.ts`):
  toggle cookie `platform_locale` → signed-in profile language
  (`/v1/identity/profile`, only fetched when no cookie, deduped per request
  with React `cache()`) → `Accept-Language` → English. The cookie wins over
  the profile so the toggle takes effect immediately.
- **SSR:** the root layout renders `<html lang dir>` from the resolved
  locale — no LTR flash, no client flip. The shell provides the locale to
  client components via context (`app/i18n/client.tsx`), so server and
  client render the same language.
- **Toggle** (`app/i18n/language-toggle.tsx`): writes the cookie (1 year,
  `SameSite=Lax`, `Secure` on HTTPS), syncs the legacy localStorage key,
  flips `lang`/`dir` immediately, then `router.refresh()` re-renders server
  components in the new language. A choice saved by the old direction-only
  toggle (localStorage only) is migrated to the cookie on first load.
  Language names are endonyms (English / العربية), `aria-pressed` on each.
- **Formatting** (`app/i18n/locale.ts`): `formatNumber`, `formatDate`,
  `formatDateTime`, `formatMoneyMinor` (minor units). Arabic is `ar-EG`
  with Latin digits (`-u-nu-latn`): Egyptian business tools show 0–9, and
  Latin digits stay readable next to phone numbers, amounts, and IDs in RTL.
- **Enum labels** (`app/i18n/enums.ts`): API codes (conversation
  status/channel/mode, customer status, ticket status, priority) render as
  plain words in both languages; unknown codes are humanised in English and
  shown as a neutral word in Arabic, never raw.
- **Server-action errors** on migrated surfaces return catalog strings in
  the request locale. Redirect notices (home `auth_error`, organizations
  `message`) now carry codes that the page translates; provider/raw text is
  never echoed. Env-var names no longer appear in user copy on migrated
  surfaces.

## Migrated in increment 1 (complete EN + AR)

| Surface                              | Files                                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| Shell + navigation + language toggle | `app/layout.tsx`, `app/app-shell.tsx`, `app/i18n/language-toggle.tsx`                                   |
| Home                                 | `app/page.tsx` (+ auth-error codes from `app/auth/callback/route.ts`)                                   |
| Auth / identity                      | `app/preview-login/page.tsx`, `app/organizations/page.tsx` + actions                                    |
| Inbox list                           | `app/inbox/page.tsx` (filters, unread/awaiting plurals, dates)                                          |
| Customers list                       | `app/customers/page.tsx`, `app/customers/loading.tsx`                                                   |
| Tickets list                         | `app/tickets/page.tsx`, create/SLA forms, `app/tickets/actions.ts` errors                               |
| Approvals inbox                      | `app/approvals/page.tsx`, 4 execute forms, `app/approvals/actions.ts` errors, bilingual approval labels |
| Shared                               | `app/list-page.ts` showing-label                                                                        |

Page titles (`generateMetadata`) are localised for home/shell, organizations,
customers, and approvals.

## Migrated in increment 2 (complete EN + AR)

Admin, sales (incl. pipeline builder), campaigns (incl. operation button),
and the shared approval form/state. Page titles localised; redirect notices
carry codes; server-action errors in the request locale.

## Migrated in increment 3 (complete EN + AR)

| Surface  | Files                                                                                           |
| -------- | ----------------------------------------------------------------------------------------------- |
| Recovery | `app/recovery/page.tsx`, `app/recovery/[opportunityId]/page.tsx`, `app/recovery/actions.ts`     |
| Returns  | `app/returns/page.tsx`, `app/returns/new/page.tsx`, `app/returns/[requestId]/page.tsx`, actions |

312 new catalog keys (incl. recovery/attempt/offer/consent, return/inspection/
restock/refund/exchange, order/financial/fulfillment/payment enum labels).
Page titles localised on all five pages; redirect notices carry codes the
page translates (raw API detail never echoed); approval-action and validation
errors return catalog strings in the request locale; dates/numbers/money via
locale formatters; order/customer/policy values wrapped in `<bdi>`, reason/
event/suppression codes shown as `<code>`.

## Migrated in increment 4 (complete EN + AR)

| Surface    | Files                                                                          |
| ---------- | ------------------------------------------------------------------------------ |
| Governance | `app/governance/page.tsx`, `actions.ts`, `governance-format.ts`, `loading.tsx` |
| Onboarding | `app/onboarding/page.tsx`, `actions.ts`                                        |
| Developers | `app/developers/page.tsx`, `actions.ts`, `developer-format.ts`, `loading.tsx`  |

291 new catalog keys. Page titles localised; onboarding redirect notices
carry codes the page translates; approval-action and validation errors
return catalog strings in the request locale; dates/numbers via locale
formatters; consent channel/status via enum labels (SMS/Push added).
Bilingual API data labels (`labelEn`/`labelAr`, purge descriptions, erasure
plan, endpoint `summaryEn`/`summaryAr`) now render only the active
locale's label. English-only API data shown as returned: inventory
purpose/exemption text, permission descriptions, catalog coverage text,
webhook disabled reason, delivery error, and the one-time secret note.

## Migrated in increment 5 (complete EN + AR)

| Surface       | Files                                                                         |
| ------------- | ----------------------------------------------------------------------------- |
| Automations   | `app/automations/page.tsx`, `actions.ts`, `loading.tsx`, `test-run-form.tsx`  |
| Team          | `app/team/page.tsx`, `actions.ts`                                             |
| Configuration | `app/configuration/page.tsx`, `actions.ts`, `loading.tsx`, `preview-form.tsx` |

241 new catalog keys (incl. automation/run/setup status, goal, customer/
commerce model enum labels; member/invitation/MFA/grade/lead-status labels
already existed). Page titles localised; redirect notices carry codes the
page translates (raw API detail never echoed — draft-with-problems notices
are now generic, with bundle problems still listed on the version page);
approval-action and validation errors return catalog strings in the request
locale; dates/numbers via locale formatters; names/emails wrapped in
`<bdi>`, trigger codes in `<code>`. English-only API data shown as returned:
automation catalog trigger/action/field labels, test-run summary/trace,
role names/descriptions and permission codes, configuration validation/
diff/rollback/preview text, and run `lastError`.

## Migrated in increment 6 (complete EN + AR)

| Surface     | Files                                                                            |
| ----------- | -------------------------------------------------------------------------------- |
| Billing     | `app/billing/page.tsx`, `actions.ts`, `billing-format.ts`, `loading.tsx`         |
| Knowledge   | `app/knowledge/page.tsx`, `actions.ts`, `knowledge-format.ts`, `loading.tsx`     |
| Custom data | `app/custom-data/page.tsx`, `actions.ts`, `custom-data-format.ts`, `loading.tsx` |

224 new catalog keys (incl. subscription/invoice status, knowledge scope,
field-type/relation-target enum labels; pluralised parts/documents/records
and freshness). Page titles localised; redirect notices carry codes the
page translates (draft-invoice notice carries the invoice number as a
parameter; raw API detail never echoed); approval-action errors return
catalog strings in the request locale; dates/numbers/money via locale
formatters; names/numbers/values wrapped in `<bdi>`. Bilingual API data
labels (plan `nameEn`/`nameAr`, quota `labelEn`/`labelAr`) now render only
the active locale's label. English-only API data shown as returned:
payment-collection text, meter units/keys, invoice line descriptions,
collection/document names and search-hit text, list/field names, choice
options and record values.

## Migrated in increment 7 (complete EN + AR)

| Surface   | Files                                                                                               |
| --------- | --------------------------------------------------------------------------------------------------- |
| Operators | `app/operators/page.tsx`, `actions.ts`, `operators-format.ts`, `loading.tsx`                        |
| Settings  | `app/settings/page.tsx`, `actions.ts`                                                               |
| Orders    | `app/orders/page.tsx`, `actions.ts`, `[orderId]/page.tsx`, `order-workflow-controls.tsx`            |
| Shipping  | `app/shipping/page.tsx`, `actions.ts`, `[shipmentId]/page.tsx`, `routing/page.tsx`, rescue controls |

450 new catalog keys (incl. risk, MFA requirement, store/workflow/change-kind/
provider-operation, shipment/tracking/rescue/attempt, location-level and
routing-status enum labels; pluralised order lines and tracking events).
Page titles localised on all seven pages; redirect notices carry codes the
page translates (operator run summaries are no longer echoed in the URL);
approval-action and validation errors return catalog strings in the request
locale and raw API detail is no longer echoed from order/shipping actions;
dates/numbers/money via locale formatters; names/numbers/IDs wrapped in
`<bdi>`, handover/raw tracking codes shown as `<code>`. English-only API
data shown as returned: operator name/summary/tool ids, run summary/answer/
trace and citation titles, member/store/zone/location/carrier/service names,
order source and line titles/SKUs, duplicate reasons, change-request
reason/patch, destination address fields, tracking description/location and
rescue summary/failure reason. The fixed English rescue summary sent to the
API as the record text is unchanged.

## Migrated in increment 8 (final sweep, complete EN + AR)

| Surface       | Files                                                                                                                                                                  |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Analytics     | `app/analytics/page.tsx`, `loading.tsx`, `analytics-format.ts` (+ test)                                                                                                |
| Customer 360  | `app/customers/[customerId]/page.tsx`, suppression/segment forms + actions, merge page/form/actions, `new/`, `bulk-tag/`, `import/` (incl. `csv.ts` error keys + test) |
| Inbox         | `app/inbox/[conversationId]/page.tsx`, compose form, actions; `app/inbox/templates/` page/form/actions                                                                 |
| Organizations | `app/organizations/new/page.tsx` (+ onboarding redirect notices now carry codes)                                                                                       |
| Segments      | `app/segments/page.tsx`, `create-segment-form.tsx`, `actions.ts`                                                                                                       |
| Integrations  | `app/integrations/page.tsx`, `actions.ts`, connection/webhook/development controls                                                                                     |
| Ticket detail | `app/tickets/[ticketId]/page.tsx`, `ticket-mutation-forms.tsx`                                                                                                         |
| Placeholder   | `app/[surface]/page.tsx` (surface names via catalog)                                                                                                                   |

448 new catalog keys (incl. message direction/sender/delivery, segment
mode/status, sync kind/state, provider-action state, ticket visibility,
SLA event, contact/identity enum labels; pluralised recorded/uncosted/
members/items/webhooks/tagged/imported/evaluated counts). Page titles
localised (analytics, customer profile, create customer/organization);
server-action and loader errors return catalog strings in the request
locale; the organizations/new redirect notice and CSV parse errors now
carry codes/keys instead of English text, and env-var names no longer
appear in user copy. Dates/numbers/money via locale formatters (analytics
money now uses the shared `Intl` currency format, e.g. `EGP 100.00`);
names/values/IDs/URLs wrapped in `<bdi>`, connector/identity/action codes
in `<code>`. Bilingual API data labels (metric `nameEn`/`nameAr`) now
render only the active locale's label. English-only API data shown as
returned: metric `descriptionEn`, ROI `reasons`/`methodEn`/`labelEn`,
meter keys/units, template and segment names/descriptions, customer
names/tags/reasons, message bodies, ticket titles/comments, connection
display names, provider action types, and last error codes. Contact-point
labels stored on create/import (`Email`/`Phone`/`Imported email`/`Imported
phone`) are record data sent to the API, unchanged.

## Coverage gate

`app/i18n/hardcoded-strings.test.ts` parses every migrated file with the
TypeScript AST and fails on hardcoded user-visible English: JSX text,
visible attributes (`title`, `placeholder`, `aria-label`, `label`,
`description`, `eyebrow`, `alt`), literal strings rendered in JSX, and
`error`/`detail`/`message` string properties. Message keys, class names,
codes, IANA timezone IDs, and endonyms are not prose and are allowed.
Since increment 8 `MIGRATED_FILES` covers **every `.tsx` file under
`app/`** (plus migrated actions/format files), and a second test asserts
that coverage by walking the tree — a new surface cannot ship unmigrated;
add its files to `MIGRATED_FILES` when you build it.

## Remaining unmigrated surfaces

**None — remaining count 0** (increment 8, 2026-12-14). All 27 files /
234 strings left after increment 7 are migrated, and the coverage gate
now spans every `.tsx` surface file. The only English that can still
appear in Arabic mode is English-only API data shown as returned
(documented per increment above) and stored record labels; there is no
hardcoded UI chrome left. Internal `throw new Error(...)` messages in
server actions (e.g. conversation command failures) are operator/log
text, not rendered copy, matching the earlier increments' precedent.

## RTL, accessibility, responsive (migrated surfaces)

- Logical CSS properties were already the norm; no physical
  left/right/margin/padding rules exist in the four stylesheets. Increment 1
  kills `letter-spacing`/`text-transform` under `[dir='rtl']` for every
  heading/eyebrow/table-header style (spacing breaks Arabic letter joining)
  and relaxes Arabic heading line-height.
- Phone/contact/slug/user/org values are wrapped in `<bdi>` (and `dir="ltr"`
  where already present) so they stay readable inside RTL text.
- Font stack is system fonts with Arabic-capable faces
  (`'Noto Sans Arabic'`, `'IBM Plex Sans Arabic'`, Tahoma) — no webfont
  dependency added.
- Focus: 3px `:focus-visible` outlines now cover all links on migrated
  surfaces (pagination/clear/row actions previously had none); inputs,
  buttons, nav links, and the skip link already had them. Keyboard order is
  DOM order: skip link → brand → org → language toggle → sign in/out → nav →
  content.
- Touch targets: primary buttons, nav links, org switcher, surface/action
  links, pagination, clear-filter, and inbox mark-read/unread buttons are
  all ≥ 2.75rem (44px).
- Input borders on migrated forms use `#7c8794` (3.65:1 on white) instead of
  the decorative divider token, so field boundaries are identifiable.
- Contrast (computed from tokens): ds text on surface 17.76:1, ds muted on
  surface 5.96:1 / on bg 5.56:1, primary button 17.76:1, secondary
  (tinted, not white) 15.09:1, danger 7.46:1, focus ring 6.16:1, legacy ink
  on paper 15.88:1, legacy muted on paper 4.81:1, accent on paper 5.77:1,
  unread badge 5.77:1, awaiting badge 6.07:1, SLA ok 6.69:1, SLA breached
  6.94:1, form error 6.76:1. All text pairs pass WCAG AA (≥4.5:1). The
  decorative card border (`#c9d0da`, 1.55:1) is not used to identify
  controls.
- Responsive (CSS-level): shell nav becomes a horizontal scroll row ≤860px;
  customers table card-ifies ≤520px with localised `data-label`s and
  scrolls horizontally between; list filters wrap; page headers wrap.
  **Browser proof is still owed** — no live/visual check was run for this
  increment; the CRM e2e spec now asserts real Arabic heading/button text
  after toggling, but e2e was not executed here.

## Adding a string

1. Add the English key + Arabic translation to `app/i18n/messages.ts`
   (plain simple words; Arabic simple professional MSA). The compiler and
   parity test reject a missing Arabic entry.
2. Server component: `const { locale, t } = await getTranslations();`
   Client component: `const { locale, t } = useTranslations();`
3. Dates/numbers/money: `formatDateTime(locale, …)` etc. — never bare
   `toLocaleString()`. Enum codes: `enumLabel(locale, group, value)`.
4. Add the file to `MIGRATED_FILES` in `hardcoded-strings.test.ts` —
   the coverage test fails until every `.tsx` surface is listed.
