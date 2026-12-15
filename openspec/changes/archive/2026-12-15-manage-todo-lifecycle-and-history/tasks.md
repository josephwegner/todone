## 1. Lifecycle Persistence and APIs

- [x] 1.1 Extend Todo persistence with archived status, `preArchiveStatus`, versioning, restricted full deletion snapshots, and history query projections; completion: active and historical queries are non-overlapping and audit snapshots are absent from product APIs.
- [x] 1.2 Implement active-edit validation including the same trimmed 1–200 character title limit as creation and conditional parent edit, archive, state-preserving restore, and confirmed product-deletion APIs; completion: completed/archived metadata edits fail and stale requests cannot overwrite current state.
- [x] 1.3 Implement role-scoped history plus one conditional completed-to-active operation for child undo and parent reopen; completion: children access only own history and undo only their own completion, while parents may reopen any household completion.
- [x] 1.4 Integrate full child-account removal with purge of associated Todos, history, and restricted audit snapshots; completion: no removed-child data remains after successful account deletion.

## 2. Lifecycle and History UI

- [x] 2.1 Produce and review compact-first active/history reference states using `visual-design-foundation`, including completed/archived hierarchy, actor/time metadata, empty/error/conflict states, correction actions, and destructive confirmation; completion: accepted anatomy preserves chronological DOM order and separates ordinary reversible actions from deletion before final styling.
- [x] 2.2 Add accessible parent edit, archive, restore, reopen, and deletion-confirmation controls; completion: controls appear only in allowed states, cancellation leaves data unchanged, and errors offer recovery.
- [x] 2.3 Add the first parent-visible completion history and child history using live profile identity, with child undo only on eligible own completions; completion: a parent can verify actor/time and empty, loading, error, retry, already-changed, and responsive states are present.

## 3. Verification

- [x] 3.1 Add unit and integration tests for active-edit rules, pre-archive restore, archived mutation denial, undo/reopen authorization, product deletion and audit isolation, account-removal purge, edit-vs-edit conflicts, lifecycle races, and role boundaries; completion: all accepted transitions and negative cases pass.
- [x] 3.2 Add Playwright and accessibility tests for archival, active/completed restore, child undo, parent reopen, deletion confirmation/cancellation, and child history; completion: keyboard and screen-reader flows pass at all responsive targets.
- [x] 3.3 Capture and manually review active, completed, archived, empty, conflict, and destructive states at compact, medium, wide, 320-pixel reflow, and 200-percent zoom; completion: history remains visually quiet and chronological, actions are progressively disclosed, long content wraps, and status does not depend on color alone.
- [x] 3.4 Run all required quality checks; completion: format, lint, typecheck, unit, integration, build, Playwright, and accessibility checks pass.

## Central authorization integration

- [x] Register each delivered protected operation in the shared capability registry and central policy with explicit principal, trusted context and lifecycle rules; update the authorization matrix, response capabilities/actions and policy plus endpoint-negative tests, including denial before side effects and completed-replay boundaries. Completion: no feature-local role/state authorization or client-supplied grant is introduced.
