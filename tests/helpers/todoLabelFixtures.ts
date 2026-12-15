import { expect, type Page, type Route } from '@playwright/test';
import { Capability } from '../../shared/authorizationCapabilities';
import {
  TodoApi,
  TodoStatus,
  isValidTodoLabelName,
  normalizeTodoLabelName,
  todoLabelComparisonKey,
  type ActiveTodo,
  type HistoricalTodo,
  type TodoLabel,
  type TodoMember,
} from '../../shared/todoContract';
import { installSessionHttpFixture, signInSynthetic, syntheticAccounts } from './browserSession';
import { assignee } from './todoFixtures';

export const bedtime: TodoLabel = { labelId: 'bedtime', displayName: 'Bedtime' };
export const morning: TodoLabel = { labelId: 'morning', displayName: 'Morning' };

export interface LabelState {
  labels: TodoLabel[];
  todos: ActiveTodo[];
  history: HistoricalTodo[];
  writes: Array<{ method: string; path: string; body: unknown }>;
}

export function labelState(overrides: Partial<LabelState> = {}): LabelState {
  return { labels: [bedtime, morning], todos: [], history: [], writes: [], ...overrides };
}

export async function openLabelPage(
  page: Page,
  account: 'parentone' | 'childtwo',
  state: LabelState,
) {
  const profile = syntheticAccounts[account];
  const members: TodoMember[] =
    account === 'parentone'
      ? [
          {
            memberId: profile.memberId,
            displayName: profile.displayName,
            color: profile.color,
            allowedActions: [Capability.todoAssign],
          },
          { ...assignee },
        ]
      : [
          {
            memberId: profile.memberId,
            displayName: profile.displayName,
            color: profile.color,
            allowedActions: [],
          },
        ];
  function options() {
    const used = new Set(
      [...state.todos, ...state.history]
        .filter((todo) => todo.assigneeMemberId === profile.memberId && todo.labelId)
        .map((todo) => todo.labelId!),
    );
    return state.labels.map((label) => ({ ...label, usedByCaller: used.has(label.labelId) }));
  }
  async function handleWrite(route: Route) {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const body = request.postDataJSON();
    state.writes.push({ method: request.method(), path, body });
    if (path === TodoApi.labels && request.method() === 'POST') {
      const { name } = body;
      if (!isValidTodoLabelName(name))
        return route.fulfill({
          status: 422,
          json: {
            error: {
              code: 'VALIDATION_FAILED',
              fieldErrors: [
                {
                  field: 'name',
                  code: 'INVALID_TODO_LABEL_NAME',
                  message: 'Enter a label of 1 to 40 characters.',
                },
              ],
            },
          },
        });
      const displayName = normalizeTodoLabelName(name);
      if (
        state.labels.some(
          (label) =>
            todoLabelComparisonKey(label.displayName) === todoLabelComparisonKey(displayName),
        )
      )
        return route.fulfill({
          status: 422,
          json: {
            error: {
              code: 'VALIDATION_FAILED',
              fieldErrors: [
                {
                  field: 'name',
                  code: 'TODO_LABEL_DUPLICATE',
                  message:
                    'That label already exists in this household. Select the existing label instead.',
                },
              ],
            },
          },
        });
      const label = {
        labelId: displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'label',
        displayName,
      };
      state.labels.push(label);
      return route.fulfill({ status: 201, json: { label } });
    }
    if (path === TodoApi.create && request.method() === 'POST') {
      const todo: ActiveTodo = {
        todoId: `todo-${state.todos.length + 1}`,
        title: body.title,
        assigneeMemberId: body.assigneeMemberId,
        ...(body.dueDate ? { dueDate: body.dueDate } : {}),
        ...(body.labelId ? { labelId: body.labelId } : {}),
        status: TodoStatus.active,
        version: 1,
        allowedActions: [Capability.todoComplete, Capability.todoEdit, Capability.todoArchive],
      };
      state.todos.push(todo);
      return route.fulfill({ status: 201, json: { todo } });
    }
    if (/^\/api\/v1\/todos\/[^/]+\/label$/.test(path)) {
      const todoId = decodeURIComponent(path.split('/').at(-2)!);
      const row =
        state.todos.find((todo) => todo.todoId === todoId) ??
        state.history.find((todo) => todo.todoId === todoId);
      if (!row) return route.fulfill({ status: 404, json: {} });
      const updated = { ...row, version: row.version + 1 };
      if (body.labelId === null) delete (updated as { labelId?: string }).labelId;
      else updated.labelId = body.labelId;
      if (updated.status === TodoStatus.active)
        state.todos = state.todos.map((todo) =>
          todo.todoId === todoId ? (updated as ActiveTodo) : todo,
        );
      else
        state.history = state.history.map((todo) =>
          todo.todoId === todoId ? (updated as HistoricalTodo) : todo,
        );
      return route.fulfill({ json: { todo: updated } });
    }
    throw new Error(`Unexpected label fixture write ${request.method()} ${path}`);
  }
  await installSessionHttpFixture(page.context(), async (route, caller) => {
    expect(caller).toBe(account);
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (request.method() === 'GET') {
      if (path === TodoApi.labels) {
        const prefix = (url.searchParams.get(TodoApi.prefixQuery) ?? '').trim().toLowerCase();
        return route.fulfill({
          headers: { 'cache-control': 'no-store' },
          json: {
            labels: state.labels.filter((label) =>
              label.displayName.toLowerCase().startsWith(prefix),
            ),
          },
        });
      }
      if (path === TodoApi.list) {
        if (request.headers()[TodoApi.viewHeader] === TodoApi.assigneesView) {
          expect(account).toBe('parentone');
          return route.fulfill({ headers: { 'cache-control': 'no-store' }, json: { members } });
        }
        const labelId = url.searchParams.get(TodoApi.labelQuery);
        return route.fulfill({
          headers: { 'cache-control': 'no-store' },
          json: {
            members,
            todos: labelId ? state.todos.filter((todo) => todo.labelId === labelId) : state.todos,
            labels: options(),
          },
        });
      }
      if (path === TodoApi.history) {
        const labelId = url.searchParams.get(TodoApi.labelQuery);
        return route.fulfill({
          headers: { 'cache-control': 'no-store' },
          json: {
            todos: labelId
              ? state.history.filter((todo) => todo.labelId === labelId)
              : state.history,
            labels: options(),
          },
        });
      }
    }
    return handleWrite(route);
  });
  await signInSynthetic(page, account);
  return { state, members };
}
