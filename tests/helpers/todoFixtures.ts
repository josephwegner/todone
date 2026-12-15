import { expect, type Page, type Route } from '@playwright/test';
import { Capability } from '../../shared/authorizationCapabilities';
import { TodoApi, TodoStatus, type ActiveTodo, type TodoMember } from '../../shared/todoContract';
import {
  installSessionHttpFixture,
  signInSynthetic,
  syntheticAccounts,
  type SyntheticAccount,
} from './browserSession';

export const firstTodo: ActiveTodo = {
  todoId: 'recycling',
  title: 'Bring in the recycling bins',
  assigneeMemberId: syntheticAccounts.childtwo.memberId,
  dueDate: '2000-02-29',
  status: TodoStatus.active,
  version: 1,
  allowedActions: [Capability.todoComplete],
};
export const nextTodo: ActiveTodo = {
  todoId: 'library',
  title: 'Pack the library books',
  assigneeMemberId: syntheticAccounts.childtwo.memberId,
  status: TodoStatus.active,
  version: 3,
  allowedActions: [Capability.todoComplete],
};

export const assignee: TodoMember = {
  memberId: 'parent-house-child',
  displayName: 'Amelia-Rose Thompson Nguyen',
  color: 'LAKE',
  allowedActions: [Capability.todoAssign],
};

/** Script one synthetic caller’s responses. Real cross-account tests use the local API. */
export async function openTodos(
  page: Page,
  account: SyntheticAccount,
  todos: ActiveTodo[],
  onWrite?: (route: Route) => Promise<void>,
) {
  const { memberId, displayName, color } = syntheticAccounts[account];
  const members: TodoMember[] = [{ memberId, displayName, color, allowedActions: [] }];
  if (account === 'parentone') {
    members[0]!.allowedActions.push(Capability.todoAssign);
    members.push({ ...assignee });
  }
  await installSessionHttpFixture(page.context(), async (route, caller) => {
    const request = route.request();
    expect(caller).toBe(account);
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && path === TodoApi.labels) {
      await route.fulfill({ headers: { 'cache-control': 'no-store' }, json: { labels: [] } });
      return;
    }
    if (request.method() === 'GET') {
      expect(path).toBe(TodoApi.list);
      if (request.headers()[TodoApi.viewHeader] === TodoApi.assigneesView) {
        expect(account).toBe('parentone');
        await route.fulfill({ headers: { 'cache-control': 'no-store' }, json: { members } });
        return;
      }
      expect(todos.every((todo) => members.some((m) => m.memberId === todo.assigneeMemberId))).toBe(
        true,
      );
      await route.fulfill({
        headers: { 'cache-control': 'no-store' },
        json: { members, todos, labels: [] },
      });
      return;
    }
    expect(request.method()).toBe('POST');
    if (!onWrite) throw new Error('Unexpected Todo write');
    await onWrite(route);
  });
  await signInSynthetic(page, account);
  return members;
}

export async function confirmCompletion(route: Route, todo: ActiveTodo, alreadyCompleted = false) {
  expect(new URL(route.request().url()).pathname).toBe(TodoApi.complete(todo.todoId));
  expect(route.request().postDataJSON()).toEqual({ version: todo.version });
  await route.fulfill({
    json: {
      todo: { todoId: todo.todoId, status: TodoStatus.complete, version: todo.version + 1 },
      alreadyCompleted,
    },
  });
}

export async function failWrite(route: Route) {
  await route.fulfill({
    status: 503,
    json: { error: { code: 'UNAVAILABLE', message: 'Try again.' } },
  });
}
