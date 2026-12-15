import { expect, type Page } from '@playwright/test';
import { Capability } from '../../shared/authorizationCapabilities';
import {
  TodoApi,
  TodoStatus,
  type ActiveTodo,
  type HistoricalTodo,
  type TodoMutation,
} from '../../shared/todoContract';
import { installSessionHttpFixture, signInSynthetic, syntheticAccounts } from './browserSession';
import { assignee, firstTodo } from './todoFixtures';

const parent = { memberId: 'parent-member', displayName: 'Alex', color: 'PINE' as const };
export const active: ActiveTodo = {
  ...firstTodo,
  assigneeMemberId: assignee.memberId,
  allowedActions: [
    Capability.todoComplete,
    Capability.todoEdit,
    Capability.todoArchive,
    Capability.todoDelete,
  ],
};
export const completed: HistoricalTodo = {
  ...active,
  todoId: 'books',
  title: 'Pack the library books',
  status: TodoStatus.complete,
  version: 2,
  assignee,
  completedBy: assignee,
  completedAt: '2026-12-10T23:20:00.000Z',
  allowedActions: [
    Capability.todoReopen,
    Capability.todoArchive,
    Capability.todoDelete,
    Capability.todoLabelAssign,
  ],
};
export const archived: HistoricalTodo = {
  ...active,
  status: TodoStatus.archived,
  preArchiveStatus: TodoStatus.active,
  version: 2,
  assignee,
  archivedBy: parent,
  archivedAt: '2026-12-11T23:20:00.000Z',
  allowedActions: [Capability.todoRestore, Capability.todoDelete],
};
export const childCompletion: HistoricalTodo = {
  ...completed,
  assigneeMemberId: syntheticAccounts.childtwo.memberId,
  assignee: syntheticAccounts.childtwo,
  completedBy: syntheticAccounts.childtwo,
  allowedActions: [Capability.todoReopen],
};
export const byParent: HistoricalTodo = {
  ...childCompletion,
  todoId: 'chores',
  title: 'Feed the cat',
  completedAt: '2026-12-09T23:20:00.000Z',
  completedBy: parent,
  allowedActions: [],
};

type Row = ActiveTodo | HistoricalTodo;
interface Step {
  action: TodoMutation;
  before: Row;
  after?: Row;
  conflict?: boolean;
}
export async function historyFixture(page: Page, rows: Row[], steps: Step[] = [], child = false) {
  const account = child ? 'childtwo' : 'parentone';
  const members = child
    ? [{ ...syntheticAccounts.childtwo, allowedActions: [] }]
    : [{ ...parent, allowedActions: [Capability.todoAssign] }, assignee];
  const state = { rows, steps, failHistory: false, writes: 0 };
  await installSessionHttpFixture(page.context(), async (route, caller) => {
    expect(caller).toBe(account);
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET') {
      if (path === TodoApi.labels) return route.fulfill({ json: { labels: [] } });
      if (path === TodoApi.history) {
        if (state.failHistory) return route.fulfill({ status: 503, json: {} });
        return route.fulfill({
          json: {
            todos: state.rows.filter((row) => row.status !== TodoStatus.active),
            labels: [],
          },
        });
      }
      expect(path).toBe(TodoApi.list);
      if (request.headers()[TodoApi.viewHeader] === TodoApi.assigneesView)
        return route.fulfill({ json: { members } });
      return route.fulfill({
        json: {
          members,
          todos: state.rows.filter((row) => row.status === TodoStatus.active),
          labels: [],
        },
      });
    }
    state.writes++;
    const step = steps.shift();
    if (!step) throw new Error('Unexpected lifecycle write');
    const { action, before, after, conflict } = step;
    expect(path).toBe(TodoApi[action](before.todoId));
    expect(request.method()).toBe(
      action === 'delete' ? 'DELETE' : action === 'edit' ? 'PUT' : 'POST',
    );
    const payload = request.postDataJSON();
    expect(payload.version).toBe(before.version);
    expect(payload).not.toHaveProperty('allowedActions');
    if (action === 'edit' && !conflict)
      expect(payload).toEqual({
        version: before.version,
        title: after!.title,
        assigneeMemberId: after!.assigneeMemberId,
      });
    state.rows = state.rows.filter((row) => row.todoId !== before.todoId);
    if (after) state.rows.unshift(after);
    if (conflict)
      return route.fulfill({
        status: 409,
        json: { error: { code: 'TODO_CONFLICT' }, current: after },
      });
    if (action === 'delete') {
      expect(payload).toEqual({ version: before.version, confirmation: true });
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ json: { todo: after } });
  });
  await signInSynthetic(page, account);
  if (!child) await page.getByRole('link', { name: 'Todos', exact: true }).click();
  return state;
}
export const link = (page: Page, name: string) => page.getByRole('link', { name, exact: true });
export const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
export const actions = (page: Page, row: Row) => button(page, 'Actions for ' + row.title);
export async function choose(page: Page, row: Row, name: string) {
  await actions(page, row).press('Enter');
  await button(page, name).press('Enter');
}
