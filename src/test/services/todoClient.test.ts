import { expect, it, vi } from 'vitest';
import {
  listTodoHistory,
  mutateTodo,
  createTodo,
  listTodoAssignees,
  listTodos,
  listTodoLabels,
  createTodoLabel,
  completeTodo,
} from '../../services/todoClient';
import { TodoApi } from '../../../shared/todoContract';
import { Capability } from '../../../shared/authorizationCapabilities';

const draft = { title: 'Feed the rabbit', assigneeMemberId: 'm1' };
const todo = {
  ...draft,
  todoId: 'a',
  status: 'ACTIVE' as const,
  version: 1,
  allowedActions: [Capability.todoComplete],
};
const members = [{ memberId: 'm1', displayName: 'Taylor', color: 'PINE', allowedActions: [] }];
function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}
function session() {
  return {
    credentials: vi.fn(async (force?: boolean) => (force ? 'renewed' : 'original')),
    isCurrent: () => true,
    signal: new AbortController().signal,
  };
}
it('renews safe reads, follows a continuation only in headers, and strips unknown grants', async () => {
  const scope = session();
  const send = vi
    .fn()
    .mockResolvedValueOnce(response({}, 401))
    .mockResolvedValueOnce(
      response({
        todos: [{ ...todo, allowedActions: ['unknown', Capability.todoComplete] }],
        members,
        labels: [],
        nextCursor: 'next',
      }),
    )
    .mockResolvedValueOnce(response({ todos: [{ ...todo, todoId: 'b' }], labels: [] }));
  await expect(listTodos(scope, send)).resolves.toEqual({
    kind: 'success',
    data: { todos: [todo, { ...todo, todoId: 'b' }], members, labels: [] },
  });
  expect(scope.credentials.mock.calls).toEqual([[false], [true], [false]]);
  expect(send.mock.calls[2][0]).toBe('/api/v1/todos');
  expect(send.mock.calls[2][1]).toMatchObject({
    cache: 'no-store',
    signal: scope.signal,
    headers: { [TodoApi.cursorHeader]: 'next' },
  });
});
it('loads assignment choices in a single members-only request', async () => {
  const send = vi.fn().mockResolvedValue(response({ members, nextCursor: 'unused' }));
  await expect(listTodoAssignees(session(), send)).resolves.toEqual({
    kind: 'success',
    data: { members },
  });
  expect(send).toHaveBeenCalledExactlyOnceWith(
    TodoApi.list,
    expect.objectContaining({
      headers: expect.objectContaining({ [TodoApi.viewHeader]: TodoApi.assigneesView }),
    }),
  );
});
it('rejects missing or malformed response data without inventing an empty list or a success', async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(response({ members, todos: [{ ...todo, dueDate: 'bad-date' }] }))
    .mockResolvedValueOnce(response({ members }))
    .mockResolvedValueOnce(response({ todo }))
    .mockResolvedValueOnce(
      response({ todo: { todoId: 'b', status: 'COMPLETE', version: 2 }, alreadyCompleted: false }),
    );
  expect((await listTodos(session(), send)).kind).toBe('error');
  expect((await listTodos(session(), send)).kind).toBe('error');
  expect((await completeTodo(session(), 'a', 1, send)).kind).toBe('error');
  expect((await completeTodo(session(), 'a', 1, send)).kind).toBe('error');
});
it('posts only create fields and preserves the idempotency key without automatically resending', async () => {
  const send = vi
    .fn()
    .mockRejectedValueOnce(new Error('unknown'))
    .mockResolvedValueOnce(response({ todo }, 201));
  const input = { ...draft, allowedActions: [Capability.todoCreate] };
  expect((await createTodo(session(), input, 'save', send)).kind).toBe('error');
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][1]).toMatchObject({
    method: 'POST',
    cache: 'no-store',
    headers: { 'idempotency-key': 'save' },
    body: JSON.stringify(draft),
  });
  await expect(createTodo(session(), input, 'save', send)).resolves.toEqual({
    kind: 'success',
    data: { todoId: 'a' },
  });
});
it.each([false, true])(
  'only accepts confirmed completions (already changed %s)',
  async (alreadyCompleted) => {
    const send = vi
      .fn()
      .mockResolvedValue(
        response({ todo: { todoId: 'a', status: 'COMPLETE', version: 2 }, alreadyCompleted }),
      );
    await expect(completeTodo(session(), 'a', 1, send)).resolves.toEqual({
      kind: 'success',
      data: { todoId: 'a', alreadyCompleted },
    });
    expect(send).toHaveBeenCalledWith(
      '/api/v1/todos/a/completions',
      expect.objectContaining({ method: 'POST', body: '{"version":1}' }),
    );
  },
);
it.each([401, 403, 404, 409, 500])('handles mutation failure %s without replay', async (status) => {
  const send = vi.fn().mockResolvedValue(response({}, status));
  expect(await completeTodo(session(), 'a', 1, send)).toMatchObject({
    kind: 'error',
    denied: status === 401 || status === 403 || status === 404,
    conflict: status === 409,
  });
  expect(send).toHaveBeenCalledOnce();
});

const historical = {
  ...todo,
  status: 'COMPLETE' as const,
  version: 2,
  assignee: members[0]!,
  completedBy: members[0]!,
  completedAt: '2026-01-01T00:00:00.000Z',
  allowedActions: [Capability.todoReopen],
};
it('keeps history order, renews scoped reads and never puts the cursor in the URL', async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(response({}, 401))
    .mockResolvedValueOnce(response({ todos: [historical], labels: [], nextCursor: 'second' }))
    .mockResolvedValueOnce(
      response({
        todos: [{ ...historical, todoId: 'b', allowedActions: ['unrecognized'] }],
        labels: [],
      }),
    );
  const scope = session();
  expect(await listTodoHistory(scope, send)).toEqual({
    kind: 'success',
    data: {
      todos: [historical, { ...historical, todoId: 'b', allowedActions: [] }],
      labels: [],
    },
  });
  expect(scope.credentials.mock.calls).toEqual([[false], [true], [false]]);
  expect(send.mock.calls[2][0]).toBe(TodoApi.history);
  expect(send.mock.calls[2][1].headers[TodoApi.cursorHeader]).toBe('second');
});
it.each([
  todo,
  { ...historical, completedBy: undefined },
  { ...historical, completedAt: 'bad' },
  { ...historical, status: 'ARCHIVED' },
])('rejects malformed history', async (row) => {
  expect(
    (
      await listTodoHistory(
        session(),
        vi.fn().mockResolvedValue(response({ todos: [row], labels: [] })),
      )
    ).kind,
  ).toBe('error');
});
it('stops repeated continuations and drops partial data', async () => {
  const send = vi
    .fn()
    .mockImplementation(async () => response({ todos: [], labels: [], nextCursor: 'same' }));
  expect((await listTodoHistory(session(), send)).kind).toBe('error');
  expect(send).toHaveBeenCalledTimes(2);
});
it.each(['edit', 'archive', 'restore', 'reopen', 'delete'] as const)(
  'sends only the version and required %s fields, never retries a stale write',
  async (action) => {
    const send = vi.fn().mockResolvedValueOnce(response({ current: historical }, 409));
    const scope = session();
    expect(
      await mutateTodo(scope, todo, action, { ...todo, title: ' Feed the rabbit ' }, send),
    ).toMatchObject({ kind: 'error', conflict: true, current: historical });
    expect(send).toHaveBeenCalledOnce();
    const [path, init] = send.mock.calls[0];
    expect(path).toBe(TodoApi[action](todo.todoId));
    expect(init.signal).toBe(scope.signal);
    expect(init.method).toBe(action === 'edit' ? 'PUT' : action === 'delete' ? 'DELETE' : 'POST');
    expect(JSON.parse(init.body)).toEqual({
      version: 1,
      ...(action === 'delete' ? { confirmation: true } : action === 'edit' ? draft : {}),
    });
  },
);
it('accepts an empty confirmed deletion and rejects mismatched write confirmations', async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(response({ todo: { ...todo, todoId: 'other', version: 2 } }));
  expect((await mutateTodo(session(), todo, 'delete', undefined, send)).kind).toBe('success');
  expect((await mutateTodo(session(), todo, 'edit', draft, send)).kind).toBe('error');
});

it('keeps the current position and actions when a restored completion moves to a later page', async () => {
  const archived = {
    ...historical,
    status: 'ARCHIVED',
    preArchiveStatus: 'COMPLETE',
    archivedBy: members[0],
    archivedAt: '2026-01-02T00:00:00.000Z',
    version: 3,
    allowedActions: [Capability.todoRestore],
  };
  const other = { ...historical, todoId: 'other' };
  const restored = { ...historical, version: 4 };
  const send = vi
    .fn()
    .mockResolvedValueOnce(response({ todos: [archived, other], labels: [], nextCursor: 'after' }))
    .mockResolvedValueOnce(response({ todos: [restored], labels: [] }));
  expect(await listTodoHistory(session(), send)).toEqual({
    kind: 'success',
    data: { todos: [other, restored], labels: [] },
  });
});

it('reads label suggestions with a query prefix and validates label payloads', async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(
      response({ labels: [{ labelId: 'bedtime', displayName: '  Bedtime  ' }] }),
    )
    .mockResolvedValueOnce(response({ labels: [{ labelId: 'bad#id', displayName: 'Bad' }] }))
    .mockResolvedValueOnce(
      response(
        {
          error: {
            code: 'VALIDATION_FAILED',
            fieldErrors: [{ field: 'name', code: 'TODO_LABEL_DUPLICATE', message: 'Exists.' }],
          },
        },
        422,
      ),
    )
    .mockResolvedValueOnce(
      response({ label: { labelId: 'morning', displayName: 'Morning' } }, 201),
    );
  await expect(listTodoLabels(session(), send, 'be')).resolves.toEqual({
    kind: 'success',
    data: { labels: [{ labelId: 'bedtime', displayName: 'Bedtime' }] },
  });
  expect(send.mock.calls[0][0]).toBe('/api/v1/todos/labels?prefix=be');
  expect((await listTodoLabels(session(), send, '')).kind).toBe('error');
  await expect(createTodoLabel(session(), 'Bedtime', send)).resolves.toMatchObject({
    kind: 'error',
    fieldErrors: [{ field: 'name', code: 'TODO_LABEL_DUPLICATE' }],
  });
  await expect(createTodoLabel(session(), ' Morning ', send)).resolves.toEqual({
    kind: 'success',
    data: { labelId: 'morning', displayName: 'Morning' },
  });
  expect(send.mock.calls[3][1]).toMatchObject({
    method: 'POST',
    body: JSON.stringify({ name: ' Morning ' }),
  });
});
it('filters list and history with a label and sends only explicit label mutations', async () => {
  const listSend = vi.fn().mockResolvedValueOnce(
    response({
      members,
      todos: [],
      labels: [{ labelId: 'bedtime', displayName: 'Bedtime', usedByCaller: true }],
    }),
  );
  await expect(listTodos(session(), listSend, 'bedtime')).resolves.toEqual({
    kind: 'success',
    data: {
      members,
      todos: [],
      labels: [{ labelId: 'bedtime', displayName: 'Bedtime', usedByCaller: true }],
    },
  });
  expect(listSend.mock.calls[0][0]).toBe('/api/v1/todos?labelId=bedtime');
  const historySend = vi.fn().mockResolvedValueOnce(response({ todos: [], labels: [] }));
  await expect(listTodoHistory(session(), historySend, 'bedtime')).resolves.toEqual({
    kind: 'success',
    data: { todos: [], labels: [] },
  });
  expect(historySend.mock.calls[0][0]).toBe('/api/v1/todos/history?labelId=bedtime');
  const write = vi
    .fn()
    .mockResolvedValueOnce(response({ todo: { ...todo, labelId: 'bedtime', version: 2 } }));
  expect(await mutateTodo(session(), todo, 'label', { labelId: 'bedtime' }, write)).toEqual({
    kind: 'success',
    data: undefined,
  });
  expect(write.mock.calls[0][0]).toBe('/api/v1/todos/a/label');
  expect(write.mock.calls[0][1]).toMatchObject({
    method: 'PUT',
    body: JSON.stringify({ version: 1, labelId: 'bedtime' }),
  });
  expect((await mutateTodo(session(), todo, 'label', { labelId: 'bad#id' }, vi.fn())).kind).toBe(
    'error',
  );
  const clear = vi.fn().mockResolvedValueOnce(response({ todo: { ...todo, version: 2 } }));
  expect(await mutateTodo(session(), todo, 'label', { labelId: null }, clear)).toEqual({
    kind: 'success',
    data: undefined,
  });
  expect(clear.mock.calls[0][1].body).toBe(JSON.stringify({ version: 1, labelId: null }));
});
