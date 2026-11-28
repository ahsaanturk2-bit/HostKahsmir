# HostKashmir Customer and Admin UX Specification

Status: Draft implementation specification  
Target branch: `redesign/professional-platform`  
Baseline: `main` at `fb595a4a7e6780fd382f47e811589a8a2bdabf38`

## 1. Customer application information architecture

Keep the existing working SPA routes during the first redesign. Navigation and visual hierarchy can change without breaking current hash routes.

Primary navigation:
- Overview
- Websites
- Deployments
- Domains (future/disabled until implemented)
- Usage (future/only show verified metrics)
- Account

Secondary/help:
- Documentation or contextual help
- Contact support
- Sign out

Existing routes that must continue working: `#dashboard`, `#websites`, `#deploy`, `#versions`, `#settings`, `#account`.

## 2. Page-by-page UX

### Sign-in and registration
- One focused email-first sign-in screen.
- Explain passwordless OTP and its expiry.
- After requesting a code, show masked email, resend countdown, change-email action, and clear expired/invalid-code feedback.
- Collect the name only for a new/incomplete profile, without losing the entered email or OTP.
- Disable duplicate submission while requests are in flight.
- Preserve existing OTP API contract and secure cookie behavior.

### Overview / dashboard
- Page heading with personalized greeting and one primary "Deploy a website" action.
- Summary cards: websites used/limit, retained storage used/limit, retained versions/deployment records with accurate wording, plan.
- A first-deployment checklist for new users.
- Recent deployment activity with site, version, date and truthful status.
- Recent websites with clear live URL and actions.
- Helpful empty states and retry behavior.
- Do not label retained version rows as lifetime deployments unless a separate lifetime deployment counter is implemented.

### Websites
- Search and status/visibility filters.
- Clear grid/list toggle only if both layouts are useful and tested.
- Project cards show subdomain, public/private, active/suspended, current deployment state only when authoritative, last update and quick actions.
- Create website opens a guided form with inline validation, reserved-name guidance, domain preview and visibility explanation.
- Show remaining website allowance and explain the five-site limit.

### Website detail (new UX layer)
- Dedicated overview for one selected website.
- Sections: Overview, Deployments, Version history, Settings.
- Show public URL, copy/open actions, visibility, current release and useful timestamps.
- Preserve existing endpoints; new API work is not required for the first visual version unless a real data gap is confirmed.

### Deployments
- Choose target website before selecting files.
- Large accessible drag-and-drop area plus normal file picker.
- Support existing formats: one HTML page, folder, ZIP.
- Explain root `index.html`, 50 MB upload, 50 MB extracted size, 5,000 ZIP entry limit and 100 MB account storage.
- Preview selected files and validation results before publishing.
- Use honest stages: preparing, uploading, server processing, published, failed. Show numeric progress only if the transport/backend provides real measurable progress.
- After success show live URL, version number and actions to open site, view deployment, or deploy again.
- A failed new deployment must clearly state whether the prior live version remains active.

### Version history
- Select a website and show chronological releases.
- Identify the live version.
- Show version number, date, size and restore action.
- Restore requires confirmation explaining that the selected release will become live.
- Explain the retention policy (three versions) accurately.

### Website settings
- Group settings into General, Visibility, Address and Danger zone.
- Rename flow explains the seven-day cooldown and shows when rename becomes available if backend data can support it.
- Visibility toggle explains public/private behavior.
- Deletion uses a typed or deliberate confirmation and explains that hosted files and retained versions are removed.

### Account
- Profile name, phone and verified email.
- Save feedback and validation.
- Account status and current plan/limits.
- Sign out and session-expiry behavior.
- Do not expose sensitive internal IDs.

## 3. Admin console information architecture

Keep admin access separate from the customer application. Do not add an admin link to customer navigation.

Admin sections:
- Overview
- Customers
- Websites
- Deployments (requires an authoritative deployment/event source before showing lifetime totals)
- Activity
- Security
- System health (only after real health checks are implemented)

Admin UX requirements:
- Search, pagination and filters for large customer/site lists.
- Customer detail with profile, account status, websites, deployment/storage summaries.
- Website detail with owner, visibility, status and retained version/storage details.
- Clear suspend/reactivate flows.
- Strong confirmation for permanent deletion; explain cascading impact.
- Activity log with readable action labels, timestamps and target links.
- Password change with current/new/confirm validation.
- Show session expiry/re-authentication clearly.
- Never show a green system/backup status without a real check behind it.

## 4. Existing source-to-UX mapping

| Existing source | Role in redesign |
|---|---|
| `frontend/index.html` | Customer app semantic structure and route containers |
| `frontend/style.css` | Shared tokens, layout, responsive styles and components |
| `frontend/app.js` | Existing SPA behavior and API integration; refactor incrementally |
| `frontend/admin/index.html` | Admin console; split only after behavior tests exist |
| `backend/api.js` | Existing customer/admin API contracts; avoid breaking changes |
| `backend/auth.js` | OTP, customer sessions and profile |
| `backend/storage.js` | ZIP validation, storage quota, version retention and restore |
| `backend/website-delivery.js` | Public customer site delivery; preserve behavior |
| `.github/workflows/deploy.yml` | Production frontend deployment on main |
| `.github/workflows/deploy-backend.yml` | Production backend deployment on backend changes to main |

## 5. Known UX and implementation risks from the baseline

- Customer UI is a single-page application with a large `app.js`; avoid a risky rewrite of all behavior at once.
- `loadAllVersions()` uses `Promise.allSettled`; failed version fetches can be silently absent from dashboard statistics. Add visible partial-load/error states and distinguish unknown from zero.
- Dashboard storage/deployment figures are derived from retained version records. Use labels that accurately reflect the retained data.
- The deployment UI currently has no truthful byte-progress event; do not animate a fake percentage.
- Admin console is self-contained in one HTML file; redesign visual layer first, then modularize after behavior tests.
- Existing `redesign/frontend-upload-experience` branch is divergent (one commit ahead, 27 behind main). Do not merge blindly.
- Nested duplicate workflow path `.github/workflows/.github/workflows/deploy.yml` should be reviewed for accidental duplication before cleanup.

## 6. Implementation sequence

1. Add design tokens and component primitives without changing API behavior.
2. Redesign application shell and dashboard.
3. Redesign websites and website settings.
4. Redesign deployment flow and results.
5. Redesign version history and account.
6. Redesign admin visual system and screens.
7. Refactor JS/API structure after behavior coverage is reliable.
8. Complete security/reliability tasks in separate reviewed changes.
9. Add GitHub deployment integration as an isolated product feature.

## 7. Acceptance checklist

- Existing customer can sign in using OTP.
- Existing account name and phone are preserved.
- Existing websites remain listed and open on the same URLs.
- Create website, rename, visibility, deploy, versions, restore and delete still work.
- ZIP traversal and unsafe archive protections remain effective.
- Private/suspended/unverified sites remain inaccessible as currently intended.
- Admin can sign in, view/edit customer profile, inspect websites, suspend/reactivate, delete only after confirmation, review activity and change password.
- Responsive layout works at 320/375/768/1024/1440 px.
- Keyboard, focus, contrast, labels and reduced-motion checks pass.
- No frontend or backend workflow deploys the redesign branch to production.
