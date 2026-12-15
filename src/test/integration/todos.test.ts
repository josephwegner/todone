import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { InMemoryHouseholdRepository } from '../../../lambdas/households/repository';
import {
  createHandler,
  listHandler,
  completeHandler,
  historyHandler,
  editHandler,
  archiveHandler,
  restoreHandler,
  reopenHandler,
  deleteHandler,
  labelHandler,
  todoLabelsHandler,
  createTodoLabelHandler,
} from '../../../lambdas/todos/handlers';
import { digestInput } from '../../../lambdas/households/pendingParents';
import { Capability } from '../../../shared/authorizationCapabilities';
import { TodoApi, TodoError } from '../../../shared/todoContract';
import { MembershipRecordRepository } from '../helpers/membershipRecordRepository';

const draft = { title: '  Tidy the porch  ', assigneeMemberId: 'id-3', dueDate: '2028-02-29' };
function request(sub: string, body?: unknown, todoId?: string, key = 'create') {
  return {
    headers: { 'idempotency-key': key },
    pathParameters: todoId ? { todoId } : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
    requestContext: {
      requestId: 'request-1',
      http: { method: body === undefined ? 'GET' : 'POST' },
      authorizer: { jwt: { claims: { sub, 'cognito:username': sub, token_use: 'id', iat: 100 } } },
    },
  } as unknown as APIGatewayProxyEventV2;
}
async function fixture() {
  let n = 0;
  const repository = new InMemoryHouseholdRepository(() => `id-${++n}`);
  await repository.bootstrap({
    sub: 'parent',
    username: 'parent',
    idempotencyKey: 'one',
    name: 'Family',
    timezone: 'America/Chicago',
  });
  await repository.saveProfile({
    householdId: 'id-1',
    memberId: 'id-2',
    displayName: 'Robin',
    color: 'DUSK',
    version: 0,
  });
  for (const childSub of ['child', 'sibling'])
    await repository.provisionChild({
      callerSub: 'parent',
      childSub,
      householdId: 'id-1',
      username: childSub,
      displayName: childSub + ' name',
      color: 'LAKE',
      idempotencyKey: childSub,
    });
  await repository.bootstrap({
    sub: 'outsider',
    username: 'outsider',
    idempotencyKey: 'two',
    name: 'Other',
    timezone: 'UTC',
  });
  return { repository };
}
async function assigned(d: Awaited<ReturnType<typeof fixture>>) {
  const created = await createHandler(request('parent', draft), d);
  expect(created.statusCode).toBe(201);
  return JSON.parse(created.body!).todo;
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());
describe('Todo HTTP contracts and authorization', () => {
  it('uses live profiles, active assignments only, and never places actor IDs or receipts in responses or logs', async () => {
    const d = await fixture();
    const todo = await assigned(d);
    expect(todo).toEqual({
      ...draft,
      title: 'Tidy the porch',
      todoId: expect.any(String),
      status: 'ACTIVE',
      version: 1,
      allowedActions: [
        Capability.todoArchive,
        Capability.todoComplete,
        Capability.todoDelete,
        Capability.todoEdit,
        Capability.todoLabelAssign,
      ],
    });
    const query = vi.spyOn(d.repository.todos, 'listActive');
    const own = await listHandler(request('child'), d);
    expect(own.headers?.['cache-control']).toBe('no-store');
    expect(JSON.parse(own.body!)).toEqual({
      members: [{ memberId: 'id-3', displayName: 'child name', color: 'LAKE', allowedActions: [] }],
      todos: [{ ...todo, allowedActions: [Capability.todoComplete] }],
      labels: [],
    });
    expect(query).toHaveBeenCalledWith('id-1', 'id-3', { limit: 51 });
    expect(JSON.parse((await listHandler(request('sibling'), d)).body!).todos).toEqual([]);
    const before = await d.repository.todos.get('id-1', todo.todoId);
    await d.repository.saveProfile({
      householdId: 'id-1',
      memberId: 'id-3',
      displayName: 'Ash',
      color: 'FERN',
      version: 1,
    });
    const family = JSON.parse((await listHandler(request('parent'), d)).body!);
    expect(family.todos).toEqual([todo]);
    expect(family.members).toHaveLength(3);
    expect(family.members).toContainEqual({
      memberId: 'id-3',
      displayName: 'Ash',
      color: 'FERN',
      allowedActions: [Capability.todoAssign],
    });
    expect(await d.repository.todos.get('id-1', todo.todoId)).toEqual(before);
    const log = JSON.stringify(vi.mocked(console.log).mock.calls);
    expect(log).toContain('request-1');
    expect(log).not.toMatch(/id-3|Tidy the porch|Ash/);
  });
  it('disambiguates duplicate display names for parents only', async () => {
    const d = await fixture();
    for (const memberId of ['id-3', 'id-4'])
      await d.repository.saveProfile({
        householdId: 'id-1',
        memberId,
        displayName: 'Jamie',
        color: 'LAKE',
        version: 1,
      });
    const list = async (sub: string) => JSON.parse((await listHandler(request(sub), d)).body!);
    const members = (await list('parent')).members;
    expect(
      members
        .map((member: { username?: string }) => member.username)
        .filter(Boolean)
        .sort(),
    ).toEqual(['child', 'sibling']);
    expect((await list('child')).members).toEqual([
      { memberId: 'id-3', displayName: 'Jamie', color: 'LAKE', allowedActions: [] },
    ]);
  });
  it('rejects forged grants, non-scalar IDs, invalid dates, long titles, unknown fields and malformed requests before persistence', async () => {
    const d = await fixture();
    const write = vi.spyOn(d.repository.todos, 'create');
    for (const change of [
      { title: '  ' },
      { title: 'a'.repeat(201) },
      { dueDate: null },
      { dueDate: '2026-02-29' },
      { dueDate: '' },
      { assigneeMemberId: undefined },
      { assigneeMemberId: ['id-3'] },
      { assigneeMemberId: 'bad#id' },
    ])
      expect((await createHandler(request('parent', { ...draft, ...change }), d)).statusCode).toBe(
        422,
      );
    for (const change of [
      { capabilities: ['todo.create'] },
      { householdId: 'id-1' },
      { allowedActions: [] },
      { status: 'ACTIVE' },
    ])
      expect((await createHandler(request('parent', { ...draft, ...change }), d)).statusCode).toBe(
        400,
      );
    expect((await createHandler(request('parent', draft, undefined, ''), d)).statusCode).toBe(400);
    expect((await createHandler({ ...request('parent'), body: '{' }, d)).statusCode).toBe(400);
    for (const assigneeMemberId of ['id-6', 'absent'])
      expect(
        (await createHandler(request('parent', { ...draft, assigneeMemberId }), d)).statusCode,
      ).toBe(404);
    expect(write).not.toHaveBeenCalled();
  });
  it('rejects child creation, sibling filters and hidden completions before any unauthorized side effect', async () => {
    const d = await fixture();
    const todo = await assigned(d);
    const receipt = vi.spyOn(d.repository.todos, 'findCreateReplay');
    const target = vi.spyOn(d.repository, 'getHouseholdMemberTarget');
    const list = vi.spyOn(d.repository.todos, 'listActive');
    const complete = vi.spyOn(d.repository.todos, 'complete');
    expect((await createHandler(request('child', draft), d)).statusCode).toBe(403);
    expect(receipt).not.toHaveBeenCalled();
    expect(target).not.toHaveBeenCalled();
    const tampered = { ...request('sibling'), queryStringParameters: { assigneeMemberId: 'id-3' } };
    expect((await listHandler(tampered, d)).statusCode).toBe(400);
    expect(list).not.toHaveBeenCalled();
    for (const sub of ['sibling', 'outsider']) {
      const denied = await completeHandler(request(sub, { version: 1 }, todo.todoId), d);
      expect(denied.statusCode).toBe(404);
      expect(denied.body).toBe(
        (await completeHandler(request(sub, { version: 1 }, 'absent'), d)).body,
      );
    }
    for (const invalid of [
      { version: 1, allowedActions: ['todo.complete'] },
      { version: 1, completedBy: 'sibling' },
      { version: 1, assigneeMemberId: 'id-3' },
    ])
      expect((await completeHandler(request('parent', invalid, todo.todoId), d)).statusCode).toBe(
        400,
      );
    expect(
      (await completeHandler(request('child', { version: 0 }, todo.todoId), d)).statusCode,
    ).toBe(422);
    expect(
      (await completeHandler(request('child', { version: 2 }, todo.todoId), d)).statusCode,
    ).toBe(409);
    expect(complete).not.toHaveBeenCalled();
  });
  it('returns exactly one completion, with separate already-completed feedback and no repeated writes', async () => {
    const d = await fixture();
    const todo = await assigned(d);
    const perform = (sub: string) => completeHandler(request(sub, { version: 1 }, todo.todoId), d);
    const results = await Promise.all([perform('child'), perform('parent')]);
    const responses = results.map((r) => JSON.parse(r.body!));
    expect(responses.map((r) => r.alreadyCompleted).sort()).toEqual([false, true]);
    const winner = responses[0].alreadyCompleted ? 'parent' : 'child';
    const saved = await d.repository.todos.get('id-1', todo.todoId);
    expect(saved).toMatchObject({
      completedBy: winner,
      completedAt: expect.stringMatching(/Z$/),
      version: 2,
      status: 'COMPLETE',
    });
    const complete = vi.spyOn(d.repository.todos, 'complete');
    for (const sub of ['parent', 'child']) {
      expect(JSON.parse((await perform(sub)).body!)).toEqual({
        alreadyCompleted: true,
        todo: { todoId: todo.todoId, status: 'COMPLETE', version: 2 },
      });
      expect(JSON.parse((await listHandler(request(sub), d)).body!).todos).toEqual([]);
    }
    expect((await perform('sibling')).statusCode).toBe(404);
    expect(complete).not.toHaveBeenCalled();
    expect(await d.repository.todos.get('id-1', todo.todoId)).toEqual(saved);
  });
  it('permits a parent to assign themselves and to complete for a child without impersonation', async () => {
    const d = await fixture();
    const todo = await assigned(d);
    const own = await createHandler(
      request('parent', { assigneeMemberId: 'id-2', title: 'Call school' }, undefined, 'self'),
      d,
    );
    expect(own.statusCode).toBe(201);
    expect(
      (await completeHandler(request('parent', { version: 1 }, todo.todoId), d)).statusCode,
    ).toBe(200);
    expect(await d.repository.todos.get('id-1', todo.todoId)).toMatchObject({
      completedBy: 'parent',
    });
    expect(JSON.parse((await listHandler(request('parent'), d)).body!).todos).toEqual([
      JSON.parse(own.body!).todo,
    ]);
  });
  it('binds creation replay to normalized input and caller after a lost response', async () => {
    const d = await fixture();
    const todo = await assigned(d);
    const write = vi.spyOn(d.repository.todos, 'create');
    const replay = await createHandler(
      request('parent', { ...draft, title: draft.title.trim() }),
      d,
    );
    expect(replay.statusCode).toBe(200);
    expect(JSON.parse(replay.body!).todo).toEqual(todo);
    expect(
      (await createHandler(request('parent', { ...draft, title: 'Different' }), d)).statusCode,
    ).toBe(409);
    expect((await createHandler(request('outsider', draft), d)).statusCode).toBe(404);
    expect(write).not.toHaveBeenCalled();
  });
  it('rejects a recomputed sibling cursor before reading any list or profile', async () => {
    const d = await fixture();
    const query = vi.spyOn(d.repository.todos, 'listActive');
    const profile = vi.spyOn(d.repository, 'getProfile');
    const sk = 'ACTIVE#TODO#id-4#2026-11-01T00:00:00.000Z#sibling-todo';
    const digest = digestInput(TodoApi.list, 'child', 'id-1', 'id-3', sk);
    const cursor = Buffer.from(sk).toString('base64url') + '.' + digest;
    const result = await listHandler(
      { ...request('child'), headers: { [TodoApi.cursorHeader]: cursor } },
      d,
    );
    expect(result.statusCode).toBe(400);
    expect(query).not.toHaveBeenCalled();
    expect(profile).not.toHaveBeenCalled();
  });
  it('uses the configured title limit in API validation', async () => {
    const d = await fixture();
    const result = await createHandler(request('parent', { ...draft, title: ' '.repeat(5) }), d);
    expect(JSON.parse(result.body!).error.fieldErrors[0].message).toBe(
      'Enter a title of 1 to 200 characters.',
    );
  });
  it('loads only eligible assignees for parents and denies invalid modes before data reads', async () => {
    const d = await fixture();
    const directory = vi.spyOn(d.repository, 'listFamilyMembers');
    const todos = vi.spyOn(d.repository.todos, 'listActive').mockRejectedValue(new Error());
    const read = (sub: string, headers: Record<string, string>) =>
      listHandler({ ...request(sub), headers }, d);
    const view = { [TodoApi.viewHeader]: TodoApi.assigneesView };
    expect((await read('child', view)).statusCode).toBe(403);
    expect((await read('parent', { ...view, [TodoApi.cursorHeader]: 'page' })).statusCode).toBe(
      400,
    );
    expect((await read('parent', { [TodoApi.viewHeader]: 'unknown' })).statusCode).toBe(400);
    expect(directory).not.toHaveBeenCalled();
    const result = await read('parent', view);
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body!)).toEqual({
      members: expect.arrayContaining([
        expect.objectContaining({ memberId: 'id-3', allowedActions: [Capability.todoAssign] }),
      ]),
    });
    expect(directory).toHaveBeenCalledExactlyOnceWith('id-1');
    expect(todos).not.toHaveBeenCalled();
  });
  it('bounds pages and validates the caller and household before accepting continuation', async () => {
    const d = await fixture();
    for (let i = 0; i < 51; i++)
      expect(
        (await createHandler(request('parent', draft, undefined, 'key' + i), d)).statusCode,
      ).toBe(201);
    const directory = vi.spyOn(d.repository, 'listFamilyMembers');
    const page = JSON.parse((await listHandler(request('parent'), d)).body!);
    expect(page.todos).toHaveLength(50);
    expect(page.members).toHaveLength(3);
    const next = (sub: string, cursor: string) =>
      listHandler({ ...request(sub), headers: { [TodoApi.cursorHeader]: cursor } }, d);
    const anchor = page.todos[49];
    expect(
      (await completeHandler(request('parent', { version: anchor.version }, anchor.todoId), d))
        .statusCode,
    ).toBe(200);
    const continuation = JSON.parse((await next('parent', page.nextCursor)).body!);
    expect(continuation.todos).toHaveLength(1);
    expect(continuation.members).toBeUndefined();
    const target = await d.repository.getHouseholdMemberTarget('id-1', 'id-3');
    vi.spyOn(d.repository, 'getHouseholdMemberTarget').mockResolvedValue({
      ...target!,
      activationState: 'INACTIVE',
    });
    expect(JSON.parse((await next('parent', page.nextCursor)).body!)).toEqual({
      todos: [],
      labels: [],
    });
    expect((await next('parent', page.nextCursor + '1')).statusCode).toBe(400);
    for (const sub of ['child', 'outsider'])
      expect((await next(sub, page.nextCursor)).statusCode).toBe(400);
    expect((await next('parent', 'garbage')).statusCode).toBe(400);
    expect(directory).toHaveBeenCalledExactlyOnceWith('id-1');
  });
  it('returns a safe correlated failure if persistence is unavailable', async () => {
    const d = await fixture();
    vi.spyOn(d.repository.todos, 'create').mockRejectedValue(new Error('private-diagnostic'));
    const failure = await createHandler(request('parent', draft), d);
    expect(failure.statusCode).toBe(500);
    expect(failure.body).toContain('request-1');
    expect(failure.body).not.toContain('private-diagnostic');
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain('private-diagnostic');
  });
  it.each(['pending', 'inactive', 'unattached', 'anonymous', 'inconsistent', 'stale'] as const)(
    'denies %s before target or receipt reads',
    async (state) => {
      const activationState =
        state === 'pending' ? 'PENDING_ACTIVATION' : state === 'inactive' ? 'INACTIVE' : 'ACTIVE';
      const shared = {
        memberId: 'member',
        householdId: 'home',
        username: 'caller',
        role: 'parent' as const,
        activationState,
        createdAt: '2026-01-01',
      } as const;
      const repository = new MembershipRecordRepository('caller', {
        household: {
          householdId: 'home',
          name: 'Family',
          timezone: 'UTC',
          version: 1,
          createdAt: shared.createdAt,
        },
        lookup: {
          ...shared,
          ...(state === 'stale' ? { credentialsValidAfter: '2030-01-01T00:00:00Z' } : {}),
        },
        membership: { ...shared, sub: state === 'inconsistent' ? 'other' : 'caller' },
      });
      const reads = [
        vi.spyOn(repository, 'getHouseholdMemberTarget'),
        vi.spyOn(repository, 'listFamilyMembers'),
        vi.spyOn(repository.todos, 'listActive'),
        vi.spyOn(repository.todos, 'listHistory'),
        vi.spyOn(repository.todos, 'findCreateReplay'),
        vi.spyOn(repository.todos, 'get'),
      ];
      const sub = state === 'unattached' ? 'other' : 'caller';
      const events = [request(sub, draft), request(sub), request(sub)];
      for (const [index, handler] of [
        createHandler,
        listHandler,
        historyHandler,
        completeHandler,
        editHandler,
        archiveHandler,
        restoreHandler,
        reopenHandler,
        deleteHandler,
      ].entries()) {
        const event = events[index] ?? request(sub, { version: 1 }, 'todo');
        if (state === 'anonymous')
          delete (event.requestContext as { authorizer?: unknown }).authorizer;
        const response = await handler(event, { repository });
        expect(response.statusCode).toBe(
          state === 'anonymous' || state === 'stale' ? 401 : state === 'inconsistent' ? 500 : 403,
        );
      }
      for (const spy of reads) expect(spy).not.toHaveBeenCalled();
    },
  );
});

describe('Todo lifecycle and history', () => {
  const parentOperations = [
    [editHandler, 'edit', { ...draft, version: 1 }],
    [archiveHandler, 'archive', { version: 1 }],
    [restoreHandler, 'restore', { version: 1 }],
    [deleteHandler, 'delete', { version: 1, confirmation: true }],
  ] as const;
  it('denies child management before target reads, and hides missing and cross-household records', async () => {
    const d = await fixture();
    const { todoId } = await assigned(d);
    const read = vi.spyOn(d.repository.todos, 'get');
    const assignee = vi.spyOn(d.repository, 'getHouseholdMemberTarget');
    for (const [handler, operation, payload] of parentOperations) {
      read.mockClear();
      const mutation = vi.spyOn(d.repository.todos, operation);
      expect((await handler(request('child', payload, todoId), d)).statusCode).toBe(403);
      expect(read).not.toHaveBeenCalled();
      expect(
        (
          await handler(
            request('parent', { ...payload, allowedActions: ['todo.delete'] }, todoId),
            d,
          )
        ).statusCode,
      ).toBe(400);
      expect(read).not.toHaveBeenCalled();
      const hidden = await handler(request('outsider', payload, todoId), d);
      expect(hidden.statusCode).toBe(404);
      expect(hidden.body).toEqual((await handler(request('outsider', payload, 'missing'), d)).body);
      expect(mutation).not.toHaveBeenCalled();
    }
    expect(assignee).not.toHaveBeenCalled();
  });

  it('edits active work, validates assignment, due date and title and moves the projection on reassignment', async () => {
    const d = await fixture();
    const { todoId } = await assigned(d);
    const update = (fields: object) =>
      editHandler(request('parent', { ...draft, version: 1, ...fields }, todoId), d);
    const edit = vi.spyOn(d.repository.todos, 'edit');
    for (const change of [
      { title: '  ' },
      { title: '🌳'.repeat(201) },
      { assigneeMemberId: ['id-3'] },
      { dueDate: '2028-02-30' },
      { dueDate: null },
      { version: 0 },
    ])
      expect((await update(change)).statusCode).toBe(422);
    for (const assigneeMemberId of ['id-6', 'missing'])
      expect((await update({ assigneeMemberId })).statusCode).toBe(404);
    expect(edit).not.toHaveBeenCalled();
    const title = '🌳'.repeat(200);
    const saved = await update({
      title: ' ' + title + ' ',
      assigneeMemberId: 'id-4',
      dueDate: undefined,
    });
    expect(saved.statusCode).toBe(200);
    const { todo } = JSON.parse(saved.body!);
    expect(todo).toMatchObject({ todoId, title, assigneeMemberId: 'id-4', version: 2 });
    expect(todo).not.toHaveProperty('dueDate');
    expect(JSON.parse((await listHandler(request('child'), d)).body!).todos).toEqual([]);
    expect(JSON.parse((await listHandler(request('sibling'), d)).body!).todos).toEqual([
      { ...todo, allowedActions: [Capability.todoComplete] },
    ]);
    expect((await completeHandler(request('child', { version: 1 }, todoId), d)).statusCode).toBe(
      404,
    );
    expect(JSON.parse((await createHandler(request('parent', draft), d)).body!).todo).toEqual(todo);
    const overdue = await update({ version: 2, dueDate: '2000-01-01' });
    expect(JSON.parse(overdue.body!).todo.dueDate).toBe('2000-01-01');
  });

  it('presents live identities, preserves completion across archival and permits only own undo', async () => {
    const d = await fixture();
    const { todoId } = await assigned(d);
    const act = (sub: string, version: number) => request(sub, { version }, todoId);
    await completeHandler(act('child', 1), d);
    await d.repository.saveProfile({
      householdId: 'id-1',
      memberId: 'id-3',
      displayName: 'Ash',
      color: 'FERN',
      version: 1,
    });
    const history = async (sub: string) =>
      JSON.parse((await historyHandler(request(sub), d)).body!).todos;
    const identity = { memberId: 'id-3', displayName: 'Ash', color: 'FERN' };
    const [completed] = await history('parent');
    expect(completed).toMatchObject({
      todoId,
      version: 2,
      status: 'COMPLETE',
      completedAt: expect.stringMatching(/Z$/),
      assignee: identity,
      completedBy: identity,
    });
    expect(completed.allowedActions.sort()).toEqual(
      [
        Capability.todoArchive,
        Capability.todoDelete,
        Capability.todoLabelAssign,
        Capability.todoReopen,
      ].sort(),
    );
    expect(await history('child')).toEqual([
      { ...completed, allowedActions: [Capability.todoReopen] },
    ]);
    expect(await history('sibling')).toEqual([]);
    expect(await history('outsider')).toEqual([]);
    const edit = vi.spyOn(d.repository.todos, 'edit');
    const change = (version: number) =>
      editHandler(request('parent', { ...draft, version }, todoId), d);
    expect((await change(2)).statusCode).toBe(409);
    const archived = JSON.parse((await archiveHandler(act('parent', 2), d)).body!).todo;
    expect(archived).toMatchObject({
      status: 'ARCHIVED',
      preArchiveStatus: 'COMPLETE',
      completedAt: completed.completedAt,
      archivedBy: { displayName: 'Robin' },
      archivedAt: expect.stringMatching(/Z$/),
    });
    expect((await change(3)).statusCode).toBe(409);
    expect(edit).not.toHaveBeenCalled();
    expect(await history('child')).toEqual([{ ...archived, allowedActions: [] }]);
    for (const handler of [reopenHandler, completeHandler]) {
      const denied = await handler(act('child', 3), d);
      expect(denied.statusCode).toBe(409);
      expect(JSON.parse(denied.body!).current).toEqual({ ...archived, allowedActions: [] });
    }
    const restored = await restoreHandler(act('parent', 3), d);
    expect(JSON.parse(restored.body!).todo).toEqual({ ...completed, version: 4 });
    const undo = await reopenHandler(act('child', 4), d);
    expect(JSON.parse(undo.body!).todo).toMatchObject({ status: 'ACTIVE', version: 5 });
    expect(await history('child')).toEqual([]);
    expect(await d.repository.todos.get('id-1', todoId)).not.toHaveProperty('completedAt');
    await completeHandler(act('parent', 5), d);
    const [parentCompletion] = await history('child');
    expect(parentCompletion.completedBy).toEqual({
      memberId: 'id-2',
      displayName: 'Robin',
      color: 'DUSK',
    });
    expect(parentCompletion.allowedActions).toEqual([]);
    const reopen = vi.spyOn(d.repository.todos, 'reopen');
    for (const sub of ['sibling', 'outsider'])
      expect((await reopenHandler(act(sub, 6), d)).statusCode).toBe(404);
    expect((await reopenHandler(act('child', 6), d)).statusCode).toBe(403);
    expect(reopen).not.toHaveBeenCalled();
    expect((await reopenHandler(act('parent', 6), d)).statusCode).toBe(200);
    expect(await history('parent')).toEqual([]);
  });

  it('restores archived active work and hides a stale target after reassignment', async () => {
    const d = await fixture();
    const { todoId } = await assigned(d);
    const archived = await archiveHandler(request('parent', { version: 1 }, todoId), d);
    expect(JSON.parse(archived.body!).todo).toMatchObject({
      preArchiveStatus: 'ACTIVE',
      status: 'ARCHIVED',
    });
    expect(JSON.parse((await listHandler(request('parent'), d)).body!).todos).toEqual([]);
    const restored = await restoreHandler(request('parent', { version: 2 }, todoId), d);
    expect(JSON.parse(restored.body!).todo).toMatchObject({
      status: 'ACTIVE',
      version: 3,
      dueDate: draft.dueDate,
    });
    await editHandler(
      request('parent', { ...draft, version: 3, assigneeMemberId: 'id-4' }, todoId),
      d,
    );
    const denied = await reopenHandler(request('child', { version: 1 }, todoId), d);
    expect(denied.statusCode).toBe(404);
    expect(denied.body).not.toContain('Tidy');
  });

  it.each(['ACTIVE', 'COMPLETE', 'ARCHIVED'])(
    'requires explicit deletion of %s, hides audit data and blocks creation replay',
    async (status) => {
      const d = await fixture();
      const { todoId } = await assigned(d);
      if (status === 'COMPLETE') await completeHandler(request('child', { version: 1 }, todoId), d);
      if (status === 'ARCHIVED') await archiveHandler(request('parent', { version: 1 }, todoId), d);
      const version = status === 'ACTIVE' ? 1 : 2;
      const remove = (confirmation?: unknown) =>
        deleteHandler(request('parent', { version, confirmation }, todoId), d);
      const purge = vi.spyOn(d.repository.todos, 'delete');
      for (const value of [undefined, false, 'true'])
        expect((await remove(value)).statusCode).toBe(422);
      expect(purge).not.toHaveBeenCalled();
      const result = await remove(true);
      expect(result.statusCode).toBe(204);
      expect(result.body).toBeUndefined();
      expect((await remove(true)).statusCode).toBe(404);
      for (const handler of [historyHandler, listHandler])
        expect(JSON.parse((await handler(request('parent'), d)).body!).todos).toEqual([]);
      const replay = await createHandler(request('parent', draft), d);
      expect(replay.statusCode).toBe(409);
      expect(replay.body).not.toContain('Tidy');
      expect(await d.repository.todos.get('id-1', todoId)).toBeNull();
    },
  );
  it('returns the authorized winner when edit races edit or completion races archive', async () => {
    for (const race of ['edit', 'archive']) {
      const d = await fixture();
      const { todoId } = await assigned(d);
      const edit = (title: string) =>
        editHandler(request('parent', { ...draft, version: 1, title }, todoId), d);
      const results = await Promise.all(
        race === 'edit'
          ? [edit('A'), edit('B')]
          : [
              archiveHandler(request('parent', { version: 1 }, todoId), d),
              completeHandler(request('child', { version: 1 }, todoId), d),
            ],
      );
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      const { current, error } = JSON.parse(results.find((r) => r.statusCode === 409)!.body!);
      expect(error.code).toBe('TODO_CONFLICT');
      const saved = await d.repository.todos.get('id-1', todoId);
      expect(current).toMatchObject({
        todoId,
        version: 2,
        title: saved!.title,
        status: saved!.status,
      });
      expect(current).not.toHaveProperty('createdBy');
    }
  });
  it('restricts history continuation to the authenticated view and avoids exposing unrelated identity', async () => {
    const d = await fixture();
    for (let i = 0; i < 51; i++) {
      const created = await createHandler(request('parent', draft, undefined, 'key-' + i), d);
      const { todoId } = JSON.parse(created.body!).todo;
      expect((await completeHandler(request('child', { version: 1 }, todoId), d)).statusCode).toBe(
        200,
      );
    }
    const read = vi.spyOn(d.repository.todos, 'listHistory');
    const page = await historyHandler(request('child'), d);
    expect(read).toHaveBeenCalledWith('id-1', 'id-3', { limit: 51 });
    expect(page.headers?.['cache-control']).toBe('no-store');
    const { todos, nextCursor } = JSON.parse(page.body!);
    expect(todos).toHaveLength(50);
    expect(page.body).not.toMatch(/sibling|"id-4"|username|createdBy|receipt|Robin/);
    const continuation = (sub: string, cursor: string) =>
      historyHandler({ ...request(sub), headers: { [TodoApi.cursorHeader]: cursor } }, d);
    for (const sub of ['sibling', 'outsider', 'parent'])
      expect((await continuation(sub, nextCursor)).statusCode).toBe(400);
    expect(
      (
        await historyHandler(
          { ...request('child'), queryStringParameters: { assigneeMemberId: 'id-4' } },
          d,
        )
      ).statusCode,
    ).toBe(400);
    expect((await continuation('child', nextCursor + 'x')).statusCode).toBe(400);
    expect(read).toHaveBeenCalledTimes(1);
    const last = JSON.parse((await continuation('child', nextCursor)).body!);
    expect(last.todos).toHaveLength(1);
    expect(last.nextCursor).toBeUndefined();
    expect(todos).not.toContainEqual(last.todos[0]);
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toMatch(/Tidy|id-3|child name/);
  });
});

it('preserves the completion actor after password reset while denying stale sessions', async () => {
  const d = await fixture();
  const { todoId } = await assigned(d);
  await completeHandler(request('child', { version: 1 }, todoId), d);
  await d.repository.advanceCredentialsValidAfter('child', '2026-01-01T00:00:00Z');
  expect((await historyHandler(request('child'), d)).statusCode).toBe(401);
  const page = await historyHandler(request('parent'), d);
  expect(JSON.parse(page.body!).todos).toMatchObject([
    { todoId, completedBy: { memberId: 'id-3', displayName: 'child name' } },
  ]);
});

it('hides a deactivated assignee during conflict readback and creation replay, including after reassignment', async () => {
  const d = await fixture();
  const { todoId } = await assigned(d);
  const move = await editHandler(
    request('parent', { ...draft, assigneeMemberId: 'id-4', version: 1 }, todoId),
    d,
  );
  expect(move.statusCode).toBe(200);
  const target = await d.repository.getHouseholdMemberTarget('id-1', 'id-4');
  const removal = { target: target!, householdId: 'id-1', owner: 'owner', parentSubs: ['parent'] };
  await d.repository.childRemoval.begin(removal);
  const responses = [
    await archiveHandler(request('parent', { version: 1 }, todoId), d),
    await createHandler(request('parent', draft), d),
    await completeHandler(request('parent', { version: 2 }, todoId), d),
  ];
  for (const response of responses) {
    expect(response.statusCode).toBe(404);
    expect(response.body).not.toMatch(/Tidy|id-4|allowedActions/);
  }
  await d.repository.childRemoval.purge(removal);
  const retry = await createHandler(request('parent', draft), d);
  expect(retry.statusCode).toBe(409);
  expect(JSON.parse((await listHandler(request('parent'), d)).body!).todos).toEqual([]);
});
it('does not present an actor lookup failure as empty history', async () => {
  const d = await fixture();
  const { todoId } = await assigned(d);
  expect((await completeHandler(request('parent', { version: 1 }, todoId), d)).statusCode).toBe(
    200,
  );
  vi.spyOn(d.repository, 'getHistoryActor').mockRejectedValue(new Error('inconsistent'));
  const failed = await historyHandler(request('child'), d);
  expect(failed.statusCode).toBe(500);
  expect(failed.body).not.toMatch(/todos|Tidy|inconsistent/);
});

it('resolves an actor distinct from the assignee even after a credential cutoff', async () => {
  const d = await fixture();
  const { todoId } = await assigned(d);
  await completeHandler(request('parent', { version: 1 }, todoId), d);
  await d.repository.advanceCredentialsValidAfter('parent', '2026-01-01T00:00:00Z');
  expect((await historyHandler(request('parent'), d)).statusCode).toBe(401);
  const page = await historyHandler(request('child'), d);
  expect(JSON.parse(page.body!).todos).toMatchObject([
    { todoId, completedBy: { displayName: 'Robin' }, assignee: { displayName: 'child name' } },
  ]);
  const conflict = await reopenHandler(request('child', { version: 1 }, todoId), d);
  expect(conflict.statusCode).toBe(409);
  expect(JSON.parse(conflict.body!).current.completedBy.displayName).toBe('Robin');
});
it('distinguishes parents and children if profiles are unavailable', async () => {
  const d = await fixture();
  const { todoId } = await assigned(d);
  await completeHandler(request('parent', { version: 1 }, todoId), d);
  vi.spyOn(d.repository, 'getProfile').mockResolvedValue(null);
  const page = await historyHandler(request('parent'), d);
  expect(JSON.parse(page.body!).todos).toMatchObject([
    { todoId, completedBy: { displayName: 'Parent' }, assignee: { displayName: 'Family member' } },
  ]);
});

function withQuery(sub: string, query: Record<string, string>) {
  return Object.assign(request(sub), {
    rawQueryString: new URLSearchParams(query).toString(),
    queryStringParameters: query,
  });
}
describe('Todo labels', () => {
  async function labelFixture() {
    const data = await fixture();
    const created = await createTodoLabelHandler(request('parent', { name: '  Bedtime  ' }), data);
    expect(created.statusCode).toBe(201);
    const label = JSON.parse(created.body!).label;
    expect(label).toEqual({ labelId: expect.any(String), displayName: 'Bedtime' });
    return { ...data, label };
  }

  it('creates trimmed labels with explicit duplicate validation and case-insensitive prefix suggestions', async () => {
    const data = await labelFixture();
    const duplicate = await createTodoLabelHandler(request('parent', { name: ' bedtime ' }), data);
    expect(duplicate.statusCode).toBe(422);
    expect(JSON.parse(duplicate.body!).error.fieldErrors).toEqual([
      expect.objectContaining({ field: 'name', code: TodoError.labelDuplicate }),
    ]);
    expect(await data.repository.todos.listLabels('id-1')).toHaveLength(1);
    for (const name of ['   ', 'a'.repeat(41), ['Bedtime']]) {
      const invalid = await createTodoLabelHandler(request('parent', { name }), data);
      expect(invalid.statusCode).toBe(422);
      expect(JSON.parse(invalid.body!).error.fieldErrors[0]).toMatchObject({
        field: 'name',
        code: TodoError.labelName,
      });
    }
    expect(
      (await createTodoLabelHandler(request('parent', { name: 'Bath' }), data)).statusCode,
    ).toBe(201);
    const found = await todoLabelsHandler(withQuery('child', { prefix: ' BE ' }), data);
    expect(found.statusCode).toBe(200);
    expect(JSON.parse(found.body!)).toEqual({
      labels: [{ labelId: data.label.labelId, displayName: 'Bedtime' }],
    });
    const all = await todoLabelsHandler(withQuery('child', {}), data);
    expect(
      JSON.parse(all.body!).labels.map((label: { displayName: string }) => label.displayName),
    ).toEqual(['Bath', 'Bedtime']);
    expect(
      (
        await todoLabelsHandler(
          Object.assign(request('child'), { queryStringParameters: { prefix: 'a'.repeat(41) } }),
          data,
        )
      ).statusCode,
    ).toBe(422);
    const outsider = await createTodoLabelHandler(request('outsider', { name: 'bedtime' }), data);
    expect(outsider.statusCode).toBe(201);
    expect(JSON.parse(outsider.body!).label.labelId).not.toBe(data.label.labelId);
    expect(JSON.parse(outsider.body!).label.displayName).toBe('bedtime');
    expect(
      JSON.parse((await todoLabelsHandler(withQuery('outsider', { prefix: 'bed' }), data)).body!)
        .labels,
    ).toEqual([JSON.parse(outsider.body!).label]);
    const create = vi.spyOn(data.repository.todos, 'createLabel');
    expect(await createTodoLabelHandler(request('child', { name: 'Nope' }), data)).toMatchObject({
      statusCode: 403,
    });
    expect(await todoLabelsHandler(withQuery('outsider', { prefix: 'bed' }), data)).toMatchObject({
      statusCode: 200,
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('enforces label creation, assignment, completed relabeling, clearing and archive immutability', async () => {
    const data = await labelFixture();
    const second = JSON.parse(
      (await createTodoLabelHandler(request('parent', { name: 'Morning' }), data)).body!,
    ).label;
    const childDenied = await createHandler(
      request('child', { ...draft, labelId: data.label.labelId }),
      data,
    );
    expect(childDenied.statusCode).toBe(403);
    const foreignLabel = JSON.parse(
      (await createTodoLabelHandler(request('outsider', { name: 'Foreign' }), data)).body!,
    ).label;
    const create = vi.spyOn(data.repository.todos, 'create');
    const missing = await createHandler(
      request('parent', { ...draft, labelId: foreignLabel.labelId }, undefined, 'foreign'),
      data,
    );
    expect(missing.statusCode).toBe(404);
    expect(create).not.toHaveBeenCalled();
    const created = await createHandler(
      request('parent', { ...draft, labelId: data.label.labelId }, undefined, 'labeled'),
      data,
    );
    expect(created.statusCode).toBe(201);
    const todo = JSON.parse(created.body!).todo;
    expect(todo).toMatchObject({ labelId: data.label.labelId });
    const childList = JSON.parse((await listHandler(request('child'), data)).body!);
    expect(childList.labels).toEqual([
      { ...data.label, usedByCaller: true },
      { ...second, usedByCaller: false },
    ]);
    const siblingList = JSON.parse((await listHandler(request('sibling'), data)).body!);
    expect(siblingList.labels).toEqual([
      { ...data.label, usedByCaller: false },
      { ...second, usedByCaller: false },
    ]);
    expect(siblingList.todos).toEqual([]);
    expect(
      JSON.parse((await listHandler(withQuery('child', { labelId: second.labelId }), data)).body!),
    ).toMatchObject({ todos: [], labels: expect.any(Array) });
    expect(
      JSON.parse((await listHandler(withQuery('parent', { labelId: second.labelId }), data)).body!)
        .todos,
    ).toEqual([]);
    expect(
      JSON.parse(
        (await listHandler(withQuery('parent', { labelId: foreignLabel.labelId }), data)).body!,
      ).todos,
    ).toEqual([]);
    expect((await listHandler(withQuery('child', { labelId: 'bad#id' }), data)).statusCode).toBe(
      400,
    );
    expect(
      (
        await listHandler(
          Object.assign(request('child'), { queryStringParameters: { other: 'x' } }),
          data,
        )
      ).statusCode,
    ).toBe(400);
    const completed = await completeHandler(request('child', { version: 1 }, todo.todoId), data);
    expect(completed.statusCode).toBe(200);
    const before = await data.repository.todos.get('id-1', todo.todoId);
    expect(
      (
        await labelHandler(
          request('child', { version: 2, labelId: second.labelId }, todo.todoId),
          data,
        )
      ).statusCode,
    ).toBe(403);
    const relabeled = await labelHandler(
      request('parent', { version: 2, labelId: second.labelId }, todo.todoId),
      data,
    );
    expect(relabeled.statusCode).toBe(200);
    const labeledTodo = JSON.parse(relabeled.body!).todo;
    expect(labeledTodo).toMatchObject({
      labelId: second.labelId,
      status: 'COMPLETE',
      version: 3,
      completedAt: before?.completedAt,
      completedBy: expect.any(Object),
    });
    const history = JSON.parse(
      (await historyHandler(withQuery('parent', { labelId: second.labelId }), data)).body!,
    );
    expect(history.todos).toContainEqual(expect.objectContaining({ todoId: todo.todoId }));
    const childHistory = JSON.parse(
      (await historyHandler(withQuery('sibling', { labelId: second.labelId }), data)).body!,
    );
    expect(childHistory.todos).toEqual([]);
    const cleared = await labelHandler(
      request('parent', { version: 3, labelId: null }, todo.todoId),
      data,
    );
    expect(cleared.statusCode).toBe(200);
    expect(JSON.parse(cleared.body!).todo).not.toHaveProperty('labelId');
    expect(
      JSON.parse(
        (await historyHandler(withQuery('parent', { labelId: second.labelId }), data)).body!,
      ).todos,
    ).toEqual([]);
    const archived = await archiveHandler(request('parent', { version: 4 }, todo.todoId), data);
    expect(archived.statusCode).toBe(200);
    const archivedBefore = await data.repository.todos.get('id-1', todo.todoId);
    const deniedArchive = await labelHandler(
      request('parent', { version: 5, labelId: data.label.labelId }, todo.todoId),
      data,
    );
    expect(deniedArchive.statusCode).toBe(409);
    expect(await data.repository.todos.get('id-1', todo.todoId)).toEqual(archivedBefore);
    const invalid = await labelHandler(
      request('parent', { version: 5, labelId: 'bad#id' }, todo.todoId),
      data,
    );
    expect(invalid.statusCode).toBe(422);
  });
});
