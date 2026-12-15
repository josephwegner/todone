import type { CapabilityKey } from './authorizationCapabilities';
import type { ProfileColorId } from './profilePalette';

const collection = '/api/v1/todos';
const labels = `${collection}/labels`;
const item = (todoId: string) => `${collection}/${encodeURIComponent(todoId)}`;
const itemRoute = `${collection}/{todoId}`;
export type TodoMutation = 'edit' | 'archive' | 'restore' | 'reopen' | 'delete' | 'label';
export const TodoApi = {
  list: collection,
  labels,
  labelRoute: `${itemRoute}/label`,
  label: (todoId: string) => `${item(todoId)}/label`,
  history: `${collection}/history`,
  editRoute: itemRoute,
  deleteRoute: itemRoute,
  archiveRoute: `${itemRoute}/archives`,
  restoreRoute: `${itemRoute}/restorations`,
  reopenRoute: `${itemRoute}/reopenings`,
  edit: item,
  delete: item,
  archive: (todoId: string) => `${item(todoId)}/archives`,
  restore: (todoId: string) => `${item(todoId)}/restorations`,
  reopen: (todoId: string) => `${item(todoId)}/reopenings`,
  create: collection,
  completionRoute: `${collection}/{todoId}/completions`,
  complete: (todoId: string) => `${collection}/${encodeURIComponent(todoId)}/completions`,
  cursorHeader: 'x-todo-cursor',
  viewHeader: 'x-todo-view',
  assigneesView: 'assignees',
  labelQuery: 'labelId',
  prefixQuery: 'prefix',
} as const;

export const TodoStatus = { active: 'ACTIVE', complete: 'COMPLETE', archived: 'ARCHIVED' } as const;
export const TodoError = {
  title: 'INVALID_TODO_TITLE',
  assignee: 'INVALID_TODO_ASSIGNEE',
  dueDate: 'INVALID_TODO_DUE_DATE',
  version: 'INVALID_TODO_VERSION',
  conflict: 'TODO_CONFLICT',
  confirmation: 'TODO_CONFIRMATION_REQUIRED',
  label: 'INVALID_TODO_LABEL',
  labelName: 'INVALID_TODO_LABEL_NAME',
  labelDuplicate: 'TODO_LABEL_DUPLICATE',
} as const;
export const MAX_TODO_TITLE_LENGTH = 200;
export const MAX_TODO_LABEL_LENGTH = 40;
export interface TodoMessages {
  confirmation: string;
  parent: string;
  member: string;
  title: string;
  assignee: string;
  dueDate: string;
  label: string;
  labelName: string;
  labelDuplicate: string;
  version: string;
  invalidRequest: string;
  invalidKey: string;
  keyConflict: string;
  conflict: string;
  unavailable: string;
  failure: string;
}
export interface CreateTodoInput {
  title: string;
  assigneeMemberId: string;
  dueDate?: string;
  labelId?: string;
}
export type EditTodoInput = Omit<CreateTodoInput, 'labelId'> & { labelId?: string | null };
export interface TodoLabel {
  labelId: string;
  displayName: string;
}
export interface TodoLabelOption extends TodoLabel {
  usedByCaller: boolean;
}
export interface TodoLabelList {
  labels: TodoLabel[];
}
export interface TodoLabelAssignmentInput {
  labelId: string | null;
}
export interface ActiveTodo extends CreateTodoInput {
  todoId: string;
  status: typeof TodoStatus.active;
  version: number;
  allowedActions: CapabilityKey[];
}
export interface TodoIdentity {
  memberId: string;
  displayName: string;
  color?: ProfileColorId;
}
export interface HistoricalTodo extends Omit<ActiveTodo, 'status'> {
  status: typeof TodoStatus.complete | typeof TodoStatus.archived;
  assignee: TodoIdentity;
  completedAt?: string;
  completedBy?: TodoIdentity;
  archivedAt?: string;
  archivedBy?: TodoIdentity;
  preArchiveStatus?: typeof TodoStatus.active | typeof TodoStatus.complete;
}
export interface TodoHistoryPage {
  todos: HistoricalTodo[];
  labels: TodoLabelOption[];
  nextCursor?: string;
}
export interface TodoMember extends TodoIdentity {
  /** Only returned to parents when more than one member uses the same visible name. */
  username?: string;
  allowedActions: CapabilityKey[];
}
export interface TodoAssignees {
  members: TodoMember[];
}
export interface TodoList extends TodoAssignees {
  todos: ActiveTodo[];
  labels: TodoLabelOption[];
}
export interface TodoPage {
  todos: ActiveTodo[];
  members?: TodoMember[];
  labels?: TodoLabelOption[];
  nextCursor?: string;
}
export interface CompletedTodo {
  todoId: string;
  status: typeof TodoStatus.complete;
  version: number;
}
export function isTodoIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
export function normalizeTodoLabelName(value: string): string {
  return value.trim();
}
export function todoLabelComparisonKey(value: string): string {
  return normalizeTodoLabelName(value).toLowerCase();
}
export function isValidTodoLabelName(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const name = normalizeTodoLabelName(value);
  return name.length > 0 && [...name].length <= MAX_TODO_LABEL_LENGTH;
}
export function isValidTodoTitle(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const title = value.trim();
  return title.length > 0 && [...title].length <= MAX_TODO_TITLE_LENGTH;
}
export function isValidDueDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000'))
    return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function isOverdue(
  dueDate: string | undefined,
  timezone: string,
  now = new Date(),
): boolean {
  if (!dueDate) return false;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
  } catch (error) {
    // A device may lack a timezone the server supports. Keep showing the date without guessing.
    if (error instanceof RangeError) return false;
    throw error;
  }
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  return dueDate < `${part('year')}-${part('month')}-${part('day')}`;
}
