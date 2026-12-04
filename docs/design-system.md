# HostKashmir Design System

Status: Draft for the professional-platform redesign  
Target branch: `redesign/professional-platform`  
Product direction: premium, calm, confident hosting workspace with a distinct Kashmir-inspired identity.

## 1. Design principles

1. Clarity before decoration: users should always know what is live, what needs attention, and what action comes next.
2. Progressive disclosure: show essential actions first; place advanced configuration inside focused detail views.
3. Consistency: customer and admin applications share typography, color, spacing, controls, and feedback patterns while retaining separate navigation and authorization boundaries.
4. Honest feedback: never display fabricated deployment progress, uptime, traffic, backup health, or build status.
5. Responsive by default: desktop, tablet, and mobile are first-class layouts.
6. Accessible interaction: keyboard support, visible focus, semantic HTML, labels, readable contrast, reduced-motion support, and clear error association.

## 2. Brand and visual language

Keep the existing forest-green and Kashmir-inspired identity. Evolve it toward a refined SaaS interface rather than replacing it with a generic template.

### Color tokens (initial proposal)

| Token | Value | Usage |
|---|---|---|
| pine-950 | #102F23 | Deep brand surfaces, high-emphasis text |
| pine-900 | #123D2D | Primary brand |
| emerald-700 | #218257 | Primary action and links |
| emerald-600 | #269765 | Hover/active action |
| emerald-100 | #E7F1E9 | Soft selected and success surfaces |
| saffron-500 | #D99A35 | Restrained Kashmir accent |
| canvas | #F6F8F6 | Main application background |
| surface | #FFFFFF | Cards and dialogs |
| text-primary | #19392B | Primary text |
| text-secondary | #68786E | Secondary text |
| border | #E3EAE4 | Dividers and control borders |
| danger | #B53E36 | Destructive actions and errors |
| warning | #94651D | Warnings |
| info | #326A91 | Informational states |

Color contrast must be checked for every foreground/background pairing before release. Saffron is an accent, not a default text color.

## 3. Typography

- Primary UI: DM Sans (or a system sans-serif fallback).
- Display/headings: Manrope (or a system sans-serif fallback).
- Use a restrained type scale: 12, 13, 14, 16, 18, 22, 28, 34 px.
- Body copy should generally be 14–16 px with comfortable line height.
- Avoid tiny metadata; critical statuses and controls must remain readable.
- Keep font loading optional so the interface remains usable if Google Fonts is unavailable.

## 4. Layout and spacing

- Desktop sidebar: approximately 248–264 px; fixed only where it improves navigation.
- Main content max width: approximately 1440 px, with fluid gutters.
- Use a 4 px spacing base and a consistent 8/12/16/24/32/40/48 px scale.
- Cards: 12–16 px radius; subtle borders; shadows used sparingly.
- Forms: controls at least 44 px high where practical.
- Avoid excessive nested cards and decorative gradients.

### Responsive behavior

- Wide desktop: full sidebar, multi-column dashboard and data tables.
- Tablet: collapsible navigation, reduced grid columns, stacked detail panels.
- Mobile: drawer/bottom navigation as appropriate, single-column cards, full-width primary actions, horizontally scrollable tables only when no better compact layout exists.
- Validate at 320, 375, 768, 1024, and 1440 px widths.

## 5. Reusable component inventory

Build consistent patterns before page-specific styling:

- Application shell: sidebar, mobile navigation, topbar, breadcrumbs, page header.
- Buttons: primary, secondary, tertiary, danger, icon-only; default/hover/focus/disabled/loading.
- Form controls: text, email, phone, select, checkbox, radio, file picker; helper/error/success states.
- Surfaces: stat card, project card, panel, modal/dialog, popover.
- Status: deployment status, website status, visibility, verification, plan/usage indicators.
- Feedback: toast, inline alert, field validation, loading skeleton, empty state, error state, retry action.
- Data display: table, pagination, filter/search toolbar, activity timeline, version row.
- Deployment: drop zone, selected-file list, validation summary, progress state, result summary.
- Help: contextual tip, onboarding checklist, support panel.

All interactive elements must have visible focus styles, accessible names, and semantic roles. Icon-only buttons require labels.

## 6. Motion

- Use short transitions (roughly 120–200 ms) for hover, focus, menus, and state changes.
- Avoid large or continuous decorative motion.
- Respect `prefers-reduced-motion`.
- Never use animation to imply an operation is progressing when no progress data exists.

## 7. Content and interaction standards

- Prefer plain language over hosting jargon; explain technical terms when shown.
- Buttons use action verbs: "Create website", "Deploy site", "Restore version".
- Destructive actions explain what will be deleted and require deliberate confirmation.
- Errors explain what happened, how to fix it, and whether existing live content is unaffected.
- Empty states explain the next useful action.
- Keep customer-facing limits accurate and consistent with backend values: 5 websites, 50 MB upload, 50 MB extracted size, 100 MB storage, 3 retained versions, and 7-day rename cooldown.

## 8. Quality gates

Before a component is accepted:
- Keyboard-only operation works.
- Focus is visible and not trapped incorrectly.
- Labels and error messages are programmatically associated.
- Text and controls meet WCAG AA contrast where applicable.
- Layout works at mobile/tablet/desktop widths.
- Loading, empty, success, error, disabled, and destructive states are designed.
- No false progress or unverified system metrics are displayed.
