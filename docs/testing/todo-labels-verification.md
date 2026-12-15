# Todo label organization verification

Local implementation evidence, 2026-12-15. No deployment, authenticated Terraform plan/apply,
AWS credential access or live-provider verification occurred.

## Delivered contract

Household-scoped labels store trimmed display case and a case-folded uniqueness key, never a
label-name snapshot on Todos. Label creation is explicit from the parent Todo flow; duplicates fail
with a field-level error and leave the existing label selectable. Prefix suggestions are
case-insensitive. Todos may carry zero or one same-household label, including on completed Todos
without changing completion metadata or projections. Archived Todos reject every label mutation.
Children receive all household labels as filter options with own-used labels marked for client-side
feature ordering, while active and history filtering runs on the server after role scoping and
returns an empty authorized result for sibling-only or cross-household labels.

New authorization keys `todo.labels.read`, `todo.label.create` and `todo.label.assign` are registered
in the shared capability registry and central policy. Filtering reuses `todo.list` and
`todo.history` and never grants target access.

## Automated checks

| Check | Evidence |
| --- | --- |
| `npm run verify-local` | Passed format, lint, typecheck, 895 unit tests, 80 integration tests, production PWA build, 13 build-only Lambda artifacts and strict OpenSpec validation after the final label changes. |
| Label browser coverage | `npx playwright test tests/e2e/todo-labels.spec.ts tests/a11y/todo-labels.spec.ts` passed 25 tests across Chromium compact/medium/wide, Firefox wide and WebKit wide. |
| Chromium compact e2e/a11y | Full `tests/e2e tests/a11y` suite passed 87 tests after fixture updates for additive label metadata. |
| Label accessibility captures | `tests/a11y/todo-labels.spec.ts` passed 10 tests, checking axe WCAG A/AA, 320-pixel reflow and 200-percent enlargement while capturing suggestion, selected, create, and filtered-empty states. |
| Manual visual review | Reviewed captured compact create/no-match/create and child filtered-empty/320-pixel states. Labels remain quiet secondary text, create-versus-select wording is explicit, filter controls stack without overflow, and dynamic focus returns to the filter after clearing. |
| Diff/scope | `git diff --check`; no infrastructure changes and no dependency additions. |

Browser tests use the documented local Vite webServer and synthetic HTTP boundaries; they never
target production. Local service-boundary and build evidence is not evidence of an authenticated
production-state plan or deployment.

## Limitations and handoff

Label screenshot files are untracked under `test-results/`. No migration or backfill is required
for existing unlabeled Todos. Rollback notes are recorded in
`docs/architecture/data-model-and-access-patterns.md`; release publication and live-provider checks
remain human release-owner responsibilities.
