# Authorization Matrix

## Principals

| Principal | Meaning |
| --- | --- |
| Anonymous | No valid Cognito JWT. |
| Unattached account | Authenticated first-parent registrant with no Membership. |
| Pending parent | Authenticated additional parent whose matching lookup and household Membership are both `PENDING_ACTIVATION`; has no household authority. |
| Child | Authenticated user with an active immutable `child` Membership. |
| Parent | Authenticated user with an active immutable `parent` Membership. All parents are peers. |
| Scheduler | Non-user runtime path that generates/reconciles recurrence under a narrowly scoped service role. |
| Operator | Human with separately authorized AWS/deployment access. Not an application household role. |

Authentication proves a Cognito `sub`. Each application request then resolves active Membership. UI visibility is not authorization.

## Session

| Operation | Anonymous | Unattached | Child | Parent | Additional server rule |
| --- | --- | --- | --- | --- | --- |
| Load public PWA assets | Allow | Allow | Allow | Allow | Public static assets only; no private API cache. |
| Read current session | Deny | Self | Self | Self | Valid JWT; return exactly `sub`, `username`, `expiresAt`. |
| Sign out | No session | Self | Self | Self | Clears caller session only. |

## Bootstrap and recovery

| Operation | Anonymous | Unattached | Child | Parent | Additional server rule |
| --- | --- | --- | --- | --- | --- |
| Register first-parent account | With valid registration gate | Deny while signed in | Deny | Deny | Pre-signup trigger validates the gate; creates unattached identity only; cannot accept a join target; requires unique username and verified parent email. |
| Sign in / initiate parent Forgot Password | Allow | Allow | Allow sign-in only | Allow | Cognito rules; recovery requires that account's verified email; generic responses. |
| Create household | Deny | Self once | Deny | Deny | No existing user lookup; atomically/idempotently creates Household and initial parent Membership. |
| Read current household/membership | Deny | Returns no membership only | Own household | Own household | Derive by `sub`; never trust requested household ID. |

A pending parent is denied every ordinary household operation in this matrix. After Cognito
password setup and native email-attribute verification, the pending self may call
`POST /api/v1/parent-activations` with a renewed ID token and no body or target. Server-verified
email ownership must match the current intended-email binding under exclusive pending-account
ownership before both Membership copies activate atomically. No application operation marks
email verified from setup-code possession. Unattached, child, inactive, mismatched, missing-binding,
and corrupt identities cannot activate. Repeating as the now-active parent returns its ordinary
Membership without a Cognito mutation. Pending administrative actions acquire the same guard and
recheck pending state, so a concurrent winner cannot edit or delete an active peer. Conflicts
perform no side effects; uncertain external outcomes retain the guard for operator repair.

## Profiles and family accounts

| Operation | Child | Parent | Additional server rule |
| --- | --- | --- | --- |
| Read active household member directory | Household-safe fields | Household-safe fields | Same active household; never include recovery email. |
| Edit display name/profile color | Self only | Self only | Target Membership active; color paired with name. |
| Read/change recovery email | Deny | Self only | Cognito-backed verified replacement; another parent cannot read it. |
| Create child account | Deny | Allow | Same household; globally unique username; role fixed `child`; password never stored/logged. |
| Create parent account | Deny | Allow | Same household; role fixed `parent`; activation requires target's verified email and self-selected password. |
| Reset child password | Deny | Same-household child | Reject parent target before Cognito call. |
| Remove child account | Deny | Same-household child | Explicit confirmation and complete deployed cascade before username reuse. |
| Remove/demote parent or change any role | Deny | Deny | No such product operation. |
| Repair partial provisioning/removal | Deny | Deny | Separately authorized operator only; no product UI. |

## Todos and history

| Operation | Child | Parent | Additional server rule |
| --- | --- | --- | --- |
| Create Todo | Deny | Allow | Exactly one active same-household assignee in initial slice. |
| Read active Todos | Own assignments only | Household/member lists | Child target ID is server-derived; filters cannot broaden the base set. |
| Complete active Todo | If current assignee | Any household Todo | Conditional current `ACTIVE` state; actor from caller `sub`. |
| Edit title/due/assignee | Deny | Active household Todo | Completed/archived metadata immutable; target assignee active in household. |
| Edit Todo label | Deny | Active or completed household Todo | `todo.label.assign`; archived Todos immutable; same-household label existence condition; completion metadata unchanged. |
| Read label filter options/suggestions | Household label names | Household labels | `todo.labels.read`; never returns sibling Todo data. |
| Create household label | Deny | Allow | `todo.label.create`; trimmed 1–40 characters; case-folded uniqueness per household; explicit duplicate rejection. |
| Filter active/history by label | Own authorized set | Household authorized set | `todo.list`/`todo.history`; single label applied after role scoping; never broadens the base set. |
| Read history | Own current assignments only | Household history | Restricted deletion audits excluded. |
| Undo completion | Own assignment only when child was completion actor | Reopen any household completion | One conditional completed-to-active transition. |
| Archive active/complete Todo | Deny | Allow | Preserve pre-archive state; generated rollover-bound Todo becomes `SKIPPED`. |
| Restore archived Todo | Deny | Allow | Restore exact pre-archive active/complete state; `SKIPPED` is irreversible. |
| Delete Todo from product | Deny | Allow with confirmation | Active, complete, or archived; writes restricted audit snapshot. |
| Read restricted deletion audit | Deny | Deny | Separately authorized operator path only; never a product API. |
| Correct generated `MISSED` to `COMPLETED` | Deny | Allow | Same household; records parent and correction time. |

## Labels and recurrence templates

| Operation | Child | Parent | Scheduler | Additional server rule |
| --- | --- | --- | --- | --- |
| Read label filter options | Household label names | Household labels | Deny | `todo.labels.read`; child may see options but no sibling Todo data. |
| Create/select/clear Todo label | Deny | Allow where Todo lifecycle permits | Deny | `todo.label.create` / `todo.label.assign`; same household; active/complete mutable, archived immutable. |
| Filter active/history by label | Own authorized set | Household authorized set | Deny | Filter runs after role scoping and never broadens access. |
| Create/edit/retire recurrence template | Deny | Allow | Deny | Same-household active assignee; future generation only. |
| Read templates | Deny unless later explicitly specified | Household | Service need only | No client identifier grants authority. |
| Generate/reconcile rounds | Deny | Deny | Allow | Eligible templates only; current period only; conditional unique round key. |

## Operator and infrastructure operations

| Operation | Application users/runtime | Operator rule |
| --- | --- | --- |
| Terraform plan | Deny | Read-only plan may be prepared by an agent; a human reviews destructive changes and cost. |
| Terraform apply / production deploy | Deny | Explicit human authorization required for each production change. CI/agent success is not authorization. |
| Inspect/repair Cognito orphan | Deny | Authorized operator, pool-scoped commands, no secret logging. |
| DynamoDB restore | Deny | Authorized operator restores to a separate table, verifies data/isolation, and separately approves cutover. |
| Roll back frontend/Lambda | Deny | Human release owner selects retained artifact and verifies smoke path. |

## Enforcement rules

1. API Gateway rejects an invalid JWT before protected handlers.
2. Lambda derives `sub` only from verified claims and strongly reads the lookup, Household, and matching household Membership for every household route. Only `ACTIVE` authorizes household data; pending, inactive, credential-stale, or inconsistent records deny access.
3. Data keys use the resolved household, not a client household field.
4. The operation checks role, target membership, ownership, and lifecycle before persistence or Cognito administration.
5. Cross-household or hidden resources return the same safe result as absence.
6. Membership removal takes effect on the next API call even if a JWT remains valid.
7. Every matrix row that permits one role and denies another has integration tests for allow, role denial, cross-household denial, inactive membership, and forged identifiers.
8. New endpoints are blocked from release until this matrix and its tests are updated.
9. `POST /api/v1/parent-activations` is a narrow self-state transition, not a general household route: it accepts no target identity and may resolve only the verified caller's matching pending parent records.
10. `credentialsValidAfter` is read from the user-membership lookup. Missing/old token `iat` after a cutoff returns reauthentication denial before household data or target reads.
11. Cognito administration is dependency-injected only after the applicable caller and target rule succeeds. Its dedicated Lambda role permits only `AdminCreateUser`, `AdminGetUser` (private invitation eligibility), `AdminDeleteUser`, `AdminSetUserPassword`, `AdminUpdateUserAttributes`, and `AdminUserGlobalSignOut` on the Todone user pool; ordinary read/profile Lambda roles have no Cognito administration permission.

## Deleted-identity token boundary

The approved deletion-retention exception is a temporary `REVOKED#SHA-256(sub)/REVOCATION`
record containing no raw identity, member ID, username, name, email, or history. Child removal
publishes it atomically with inactive Membership copies before cleanup can remove the lookup.
Membership resolution and household bootstrap check it before treating an identity as unattached.
An incomplete removal retains non-expiring ownership for operator repair. After confirmed Cognito
deletion, remove ownership and set numeric `expiresAt` to deletion time plus the configured
one-hour ID-token lifetime and 60-second tolerance. Pending-parent cancellation uses the same
bound. No raw child identity survives successful removal; completed replay references associated
with that child are purged. The marker logically expires independently of eventual DynamoDB TTL
cleanup. A reused username has a new unrelated `sub` and cannot recover old identity access.

Verify stale-token bootstrap during/after deletion, partial cleanup, completed replay, reference
purge, token-bound marker expiry, and username reuse. Terraform vendors the pinned table module
with only TTL added, preserving the existing table resource address, keys, PITR, encryption, and
deletion protection. Reject any replacement plan; no apply/deploy is authorized. Rollback must
retain revocation-aware Membership/bootstrap checks until all relevant old JWTs have expired.

## Central capability decisions

Every delivered operation and its eligibility, trusted scope, safe denial and side effects are
listed in `openspec/changes/centralize-authorization-capabilities/inventory.md`. The typed registry
is `shared/authorizationCapabilities.ts`; the central policy is `lambdas/authorization/policy.ts`.
Active parent/child grants derive per request; pending/inactive/inconsistent/credential-stale
principals receive no ordinary household authority. Unattached bootstrap and proven pending-self
activation are narrow exceptions. Broad family-management and self-profile hints never authorize
a target mutation. Target context requires resolved household/member identity, role and lifecycle;
missing context denies. Repositories retain tenant keys and atomic state/version/ownership guards.
Completed retries use explicit `request.completed.replay` decisions from caller-bound completed
receipts without another side effect. Missing-target mutations still deny. Every registry key
requires principal/context decision tables and endpoint security-negative coverage.

## Todo operations

Each route resolves the current verified subject, credential cutoff and active household membership first. Anonymous and stale callers receive 401, inactive, unattached and pending callers receive 403, and inconsistent membership fails closed with 500.

| Policy key | Eligible caller | Trusted scope and outcome |
| --- | --- | --- |
| `todo.list` | Active member | Child query uses the caller's member ID and returns the caller's profile only. Unsupported query parameters fail before reading assignments. |
| `todo.list.household` | Active parent | Enables the whole active household projection and the assignee-only view. Continuations recheck current eligibility for the assignees on the page. |
| `todo.create` | Active parent | Required before target or receipt reads. Only a matching completed creation receipt and `request.completed.replay` allow a result to be returned again without a write. |
| `todo.assign` | Active parent | Target resolved within the household must be active. A missing or foreign member yields 404. A pending or inactive target yields 403. |
| `todo.complete` | Assignee or active parent | Scoped active record, current positive version, conditional transition with active caller and assignee. Other assignments are hidden from children. |
| `todo.completion.read` | Assignee or active parent | Only the current completed result of a completion request, with no actor data, history query, transition or reversal. Missing, hidden and foreign Todos yield the same 404. |
| `todo.history` | Active member | Derive the child's member scope from the principal. Return only current assigned complete and archived work, including live actor names. |
| `todo.history.household` | Active parent | Whole household history in event order. A cursor cannot widen scope. |
| `todo.manage` | Active parent | Gate management requests before target access. Each write requires its own decision below. |
| `todo.read` | Current assignee or active parent | Conflict readback requires a fresh authorized household record. Hidden, deleted and foreign targets are absent. |
| `todo.identity.read` | Active member | Only an active same-household assignee or actor referenced by a separately authorized Todo. Never a directory grant. |
| `todo.edit` | Active parent | Active Todo only. Check `todo.assign` for the replacement member. |
| `todo.archive` | Active parent | Active or complete only. Preserve state and completion data. |
| `todo.restore` | Active parent | Archived only. Recover the stored prior state. |
| `todo.reopen` | Active parent or completing child | Complete only. A child must still be assigned and match the stored completion subject. |
| `todo.delete` | Active parent | Any current household Todo with explicit confirmation. No member can read the resulting audit snapshot. |
| `todo.labels.read` | Active member | Household label names and case-insensitive prefix suggestions only. No Todo visibility is granted. |
| `todo.label.create` | Active parent | Valid trimmed label name with household-scoped case-folded uniqueness; duplicates fail before side effects. |
| `todo.label.assign` | Active parent | Active or completed Todo only; archived denied; same-household label existence condition; preserves completion metadata. |

List, history, create, label-option and label-creation grants describe the principal. The other decisions use trusted targets. Only permitted mutation actions appear on Todo rows. Clients never submit grants. Every transition requires a matching positive version, household and active membership. A stale request has no write authority, including after reassignment. A lifecycle operation never qualifies for receipt replay. A creation replay after product deletion cannot return the audit or recreate work. Label filters are applied only inside the already role-scoped active or history query and never constitute an independent authorization grant.
