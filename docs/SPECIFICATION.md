# Task Manager — functional specification

## Scope
A private, responsive, multi-user task manager with Google sign-in, a hierarchical task tree and a calendar of task events. A root task is a project; there is no separate project entity. Desktop and mobile use the same API. No task deletion, notifications, recurring events, attachments, automatic status propagation or offline editing in MVP.

## Confirmed business rules
- Task statuses: `open`, `in_progress`, `done`. New tasks start `open`. Every transition to a different status is allowed; parent and child statuses are independent.
- Effective owner = assignee if present, otherwise author. Only the effective owner may change status or task description. Author and current assignee may change assignee, including clearing it. Author is immutable.
- My tasks: assignee is current user OR assignee is null AND author is current user. All tasks: all tasks accessible to the signed-in user.
- New assignments require an enabled allowlist entry bound to the assignee's Google identity. Revocation preserves existing assignments, authorship and history. Existing references do not block otherwise permitted operations, and an authorized actor may preserve, clear or replace the assignee. An exact creation retry remains valid after assignee revocation.
- Google sign-in is restricted to explicitly allowed accounts. No public registration.
- Event date is optional; event time is optional when date is present. No task deletion in MVP.

## Proposed defaults (not explicitly confirmed)
These are implementation assumptions, not additional confirmed requirements. Record any changes here before implementing them.
- Single shared workspace: all admitted users can read all tasks and create tasks under any existing task or at root. No per-project ACL.
- Effective owner may edit title, description, parent and event fields; author and current assignee may assign. Evaluate permissions against the persisted pre-update task; do not allow self-assignment to grant extra edit rights within the same request. After reassignment, recompute permissions immediately.
- Title is required, trimmed, 1–200 characters; description and event description plain text, up to 20,000 characters each. Event description and time require a date; clearing date clears both after explicit user action in UI. New task author is the authenticated user. Default assignee and parent null.
- Calendar includes all statuses, respects My/All; completed tasks distinguishable visually. Use configurable workspace timezone (initially Europe/Berlin); date-only events are not midnight timestamps. Monday-first calendar. No timezone conversion for date-only values. Timed events represent a local wall-clock date/time in workspace timezone; no reminders in MVP.
- Default scope My; default sort siblings by creation time ascending, then UUID. Persist scope and expansion preferences locally (not secrets), per user. Root tasks have same status and rights as other tasks. No maximum logical depth, but UI must handle deep trees without horizontal overflow.
- No task status history UI in MVP; record status transitions in database for audit. No user management UI; allowlist managed by operator.

## User journeys
1. Unauthenticated user sees sign-in screen; Google authentication succeeds only for allowlisted, verified identity. Rejected account sees actionable error without exposing allowlist. Logout invalidates session.
2. Main page displays collapsible root tasks and descendants. Chevron toggles children; clicking title/row selects and opens details. My/All controls both tree and calendar. My view includes nonmatching ancestors as structural context, clearly distinguished; calendar excludes context-only tasks.
3. Calendar marks days containing matching events. Selecting day shows events (all-day first, then time, then title). Clicking event reveals full ancestor path in tree, scrolls and highlights task, opens detail; mobile switches to Tasks. Do not silently change scope.
4. Create root or child from global action or contextual child action. Shared form supports title, description, searchable expandable parent picker (including no parent), optional assignee, event date/time/description. Contextual create preselects parent. Save creates task once, refreshes tree/calendar, reveals created task if in scope. If outside scope, show saved confirmation and explicit option to switch to All; do not pretend it is visible.
5. Detail shows full path, status, author, assignee, dates, description and event. Only permitted actions shown/enabled. Edit uses same form with persisted values; fields are individually permission-aware. Assign-only users can open edit form but only assignee is editable. Status change is separate from edit.
6. Cancel, close, Escape, backdrop, switching task/scope/tab, browser back/navigation: guard unsaved changes. Offer Keep editing / Discard / Save and continue (if valid). Failed save retains draft and pending navigation does not execute. No silent discard. Browser unload uses native warning where supported; cannot guarantee mobile OS termination protection. Never store sensitive draft text in localStorage by default.
7. On concurrent modification, keep draft, show conflict and provide explicit reload/compare; no automatic overwrite. On expired session preserve in-memory draft and offer reauthentication; no automatic destructive navigation.

## Acceptance essentials
- Unauthorized requests rejected server-side even if UI is bypassed. All task reads require admitted session; all writes check permissions.
- Parent may not be self or any descendant, even with concurrent reparenting. No orphaned references.
- All six distinct status transitions work for effective owner only; no cascade to relatives.
- My filter and ancestor inclusion correct for assigned/unassigned tasks; calendar contains only matching events.
- Date-only events never shift days; invalid date/time combination rejected. Editing clears optional values explicitly.
- Saving/error/conflict/double-click/navigation paths tested. Mobile 360/390px and desktop 1280/1920px usable with no page overflow.

## Accepted implementation boundaries

Drafts remain in memory. Confirmed session retirement clears the prior workspace and its draft to preserve identity isolation. A concurrent-version conflict in the same session retains the draft. The monthly events API accepts at most 366 days and uses an inclusive start and exclusive end.
