import {
  GetItemCommand,
  QueryCommand,
  TransactWriteItemsCommand,
  TransactionCanceledException,
  type DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import {
  DynamoHouseholdRepository,
  InMemoryHouseholdRepository,
} from '../../../lambdas/households/repository';
import {
  activeKey,
  historyKey,
  backfillCompletionHistory,
  type ActiveTodoRecord,
  type TodoCreateRequest,
} from '../../../lambdas/todos/repository';
import { childRemovalSteps } from '../../../lambdas/households/childRemoval';
import { DynamoConditionalRecordStore } from '../../../lambdas/households/pendingParents';

const input: TodoCreateRequest = {
  callerSub: 'parent-sub',
  callerMemberId: 'id-2',
  householdId: 'id-1',
  assigneeMemberId: 'id-3',
  title: 'Water the plants',
  dueDate: '2028-02-29',
  idempotencyKey: 'create-once',
};
const assignee = { callerSub: 'child-sub', callerMemberId: 'id-3' };
const instant = '2026-11-01T01:30:00.000Z';

async function fixture(now = () => new Date(instant)) {
  let n = 0;
  const repository = new InMemoryHouseholdRepository(() => `id-${++n}`, now);
  await repository.bootstrap({
    sub: input.callerSub,
    username: 'parent',
    name: 'Home',
    timezone: 'America/Chicago',
    idempotencyKey: 'home',
  });
  await repository.provisionChild({
    callerSub: input.callerSub,
    householdId: input.householdId,
    childSub: assignee.callerSub,
    username: 'child',
    displayName: 'Child',
    color: 'PINE',
    idempotencyKey: 'child',
  });
  return repository;
}

describe('Todo persistence', () => {
  it('uses the injected clock for creation, projection order and completion', async () => {
    let now = instant;
    const { todos } = await fixture(() => new Date(now));
    const created = await todos.create(input);
    if (created.kind !== 'created') throw new Error('fixture');
    expect(created.todo.createdAt).toBe(instant);
    expect(activeKey(created.todo).sk).toContain(`#${instant}#`);
    now = '2026-11-01T02:30:00.000Z';
    expect(await todos.complete({ todo: created.todo, ...assignee })).toMatchObject({
      createdAt: instant,
      completedAt: now,
    });
  });
  it('orders by raw projection key and resumes after a completed cursor row without repeating work', async () => {
    const { todos } = await fixture();
    await todos.create(input);
    await todos.create({ ...input, assigneeMemberId: 'id-2', idempotencyKey: 'parent' });
    await todos.create({ ...input, idempotencyKey: 'next' });
    const all = await todos.listActive('id-1');
    expect(all.map((t) => t.assigneeMemberId)).toEqual(['id-2', 'id-3', 'id-3']);
    const first = await todos.listActive('id-1', undefined, { limit: 2 });
    expect(first).toEqual(all.slice(0, 2));
    const after = activeKey(first[1]!).sk;
    await todos.complete({ todo: first[1]!, ...assignee });
    expect(await todos.listActive('id-1', undefined, { after, limit: 2 })).toEqual(all.slice(2));
    expect(await todos.listActive('id-1', 'id-3', { after, limit: 1 })).toEqual(all.slice(2));
    await expect(todos.listActive('id-1', 'id-2', { after, limit: 1 })).rejects.toThrow();
  });
  it('converges concurrent retries, scopes active queries and never copies profile identity', async () => {
    const repository = await fixture();
    const { todos } = repository;
    const attempts = await Promise.all([todos.create(input), todos.create(input)]);
    expect(attempts.map((a) => a.kind).sort()).toEqual(['created', 'replayed']);
    const [todo] = await todos.listActive('id-1', 'id-3');
    expect(todo).toEqual({
      todoId: expect.any(String),
      householdId: 'id-1',
      title: input.title,
      dueDate: input.dueDate,
      status: 'ACTIVE',
      assigneeMemberId: 'id-3',
      version: 1,
      createdBy: input.callerSub,
      createdAt: expect.any(String),
    });
    expect(attempts).toEqual([
      expect.objectContaining({ todo }),
      expect.objectContaining({ todo }),
    ]);
    await repository.saveProfile({
      householdId: 'id-1',
      memberId: 'id-3',
      displayName: 'Renamed',
      color: 'PINE',
      version: 1,
    });
    expect(await todos.get('id-1', todo!.todoId)).toEqual(todo);
    expect(await todos.get('other', todo!.todoId)).toBeNull();
    expect(await todos.listActive('other')).toEqual([]);
    expect(await todos.listActive('id-1', 'id-2')).toEqual([]);
    expect(await todos.listActive('id-1')).toEqual([todo]);
    expect(await todos.findCreateReplay({ ...input, callerSub: 'someone-else' })).toBeNull();
    for (const change of [
      { title: 'Different' },
      { assigneeMemberId: 'id-2' },
      { dueDate: undefined },
    ]) {
      expect(await todos.create({ ...input, ...change })).toEqual({ kind: 'idempotency-conflict' });
    }
    expect(await todos.listActive('id-1')).toEqual([todo]);
  });

  it('rejects stale versions and preserves the completion winner and receipt after a race', async () => {
    const { todos } = await fixture();
    await todos.create(input);
    const [todo] = await todos.listActive('id-1');
    expect(await todos.complete({ todo: { ...todo!, version: 99 }, ...assignee })).toBeNull();
    expect(await todos.listActive('id-1')).toEqual([todo]);
    const results = await Promise.all([
      todos.complete({ todo: todo!, ...assignee }),
      todos.complete({
        todo: todo!,
        callerSub: input.callerSub,
        callerMemberId: input.callerMemberId,
      }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const completed = await todos.get('id-1', todo!.todoId);
    expect(completed).toEqual(results.find(Boolean));
    expect(completed).toMatchObject({
      status: 'COMPLETE',
      version: 2,
      completedAt: expect.stringMatching(/Z$/),
      completedBy: results[0] ? 'child-sub' : 'parent-sub',
    });
    expect(await todos.findCreateReplay(input)).toEqual({ kind: 'replayed', todo: completed });
    expect(await todos.listActive('id-1', 'id-3')).toEqual([]);
    expect(await todos.listActive('id-1')).toEqual([]);
  });

  it('rejects missing assignees, mismatched actors and late writes after deactivation', async () => {
    const repository = await fixture();
    const { todos } = repository;
    expect(await todos.create({ ...input, assigneeMemberId: 'missing' })).toEqual({
      kind: 'conflict',
    });
    expect(await todos.create({ ...input, callerSub: 'other' })).toEqual({ kind: 'conflict' });
    await todos.create(input);
    const [todo] = await todos.listActive('id-1');
    const target = await repository.getHouseholdMemberTarget('id-1', 'id-3');
    await repository.childRemoval.begin({
      householdId: 'id-1',
      target: target!,
      owner: 'owner',
      parentSubs: ['parent-sub'],
    });
    expect(await todos.create({ ...input, idempotencyKey: 'late' })).toEqual({ kind: 'conflict' });
    expect(await todos.complete({ todo: todo!, ...assignee })).toBeNull();
    expect(
      await todos.complete({
        todo: todo!,
        callerSub: input.callerSub,
        callerMemberId: input.callerMemberId,
      }),
    ).toBeNull();
    expect(await todos.get('id-1', todo!.todoId)).toEqual(todo);
  });
});

describe('Todo label persistence', () => {
  it('creates household-local case-insensitive unique labels and suggests by normalized prefix', async () => {
    const repository = await fixture();
    const { todos } = repository;
    const created = await todos.createLabel('id-1', 'Bedtime');
    expect(created).toEqual({
      kind: 'created',
      label: {
        householdId: 'id-1',
        labelId: expect.any(String),
        displayName: 'Bedtime',
        comparisonKey: 'bedtime',
      },
    });
    if (created.kind !== 'created') throw new Error('fixture');
    expect(await todos.createLabel('id-1', 'bedtime')).toEqual({ kind: 'duplicate' });
    expect(await todos.createLabel('id-1', 'Bedtime')).toEqual({ kind: 'duplicate' });
    const bath = await todos.createLabel('id-1', 'Bath');
    if (bath.kind !== 'created') throw new Error('fixture');
    expect((await todos.listLabels('id-1')).map((label) => label.displayName)).toEqual([
      'Bath',
      'Bedtime',
    ]);
    expect((await todos.suggestLabels('id-1', ' BE ')).map((label) => label.displayName)).toEqual([
      'Bedtime',
    ]);
    expect(await todos.suggestLabels('id-1', 'lunch')).toEqual([]);
    expect(await todos.listLabels('id-2')).toEqual([]);
    expect(await todos.suggestLabels('id-2', 'bed')).toEqual([]);
    expect(await todos.getLabel('id-2', created.label.labelId)).toBeNull();
    expect(await todos.createLabel('id-2', 'Bedtime')).toMatchObject({ kind: 'created' });
  });

  it('projects label-filtered active and history sets and preserves completion metadata on relabel', async () => {
    const repository = await fixture();
    const { todos } = repository;
    const first = await todos.createLabel('id-1', 'Bedtime');
    const second = await todos.createLabel('id-1', 'Morning');
    if (first.kind !== 'created' || second.kind !== 'created') throw new Error('fixture');
    const created = await todos.create({ ...input, labelId: first.label.labelId });
    if (created.kind !== 'created') throw new Error('fixture');
    expect(created.todo.labelId).toBe(first.label.labelId);
    expect(await todos.listActive('id-1', 'id-3', undefined, first.label.labelId)).toEqual([
      created.todo,
    ]);
    expect(await todos.listActive('id-1', 'id-3', undefined, second.label.labelId)).toEqual([]);
    expect(await todos.listUsedLabelIds('id-1', 'id-3')).toEqual(new Set([first.label.labelId]));
    const edited = await todos.edit({
      ...input,
      todo: created.todo,
      input: { ...input, labelId: second.label.labelId },
    });
    expect(edited?.labelId).toBe(second.label.labelId);
    expect(await todos.listActive('id-1', 'id-3', undefined, first.label.labelId)).toEqual([]);
    expect(await todos.listActive('id-1', 'id-3', undefined, second.label.labelId)).toEqual([
      edited,
    ]);
    const completed = await todos.complete({ todo: edited!, ...assignee });
    expect(completed?.labelId).toBe(second.label.labelId);
    expect(await todos.listHistory('id-1', 'id-3', undefined, second.label.labelId)).toEqual([
      completed,
    ]);
    const relabeled = await todos.setLabel({
      todo: completed!,
      callerSub: input.callerSub,
      callerMemberId: input.callerMemberId,
      labelId: first.label.labelId,
    });
    expect(relabeled).toMatchObject({
      status: 'COMPLETE',
      completedAt: completed!.completedAt,
      completedBy: completed!.completedBy,
      labelId: first.label.labelId,
      version: 4,
    });
    expect(await todos.listHistory('id-1', 'id-3', undefined, second.label.labelId)).toEqual([]);
    expect(await todos.listHistory('id-1', 'id-3', undefined, first.label.labelId)).toEqual([
      relabeled,
    ]);
    const cleared = await todos.setLabel({
      todo: relabeled!,
      callerSub: input.callerSub,
      callerMemberId: input.callerMemberId,
      labelId: null,
    });
    expect(cleared?.labelId).toBeUndefined();
    expect(await todos.listHistory('id-1', 'id-3', undefined, first.label.labelId)).toEqual([]);
    expect(await todos.listHistory('id-1', 'id-3')).toEqual([cleared]);
    expect(await todos.listUsedLabelIds('id-1', 'id-3')).toEqual(new Set());
  });

  it('rejects cross-household labels and archived relabeling at the storage boundary', async () => {
    const repository = await fixture();
    const { todos } = repository;
    const own = await todos.createLabel('id-1', 'Home');
    const foreign = await todos.createLabel('id-2', 'Home');
    if (own.kind !== 'created' || foreign.kind !== 'created') throw new Error('fixture');
    expect(await todos.create({ ...input, labelId: foreign.label.labelId })).toEqual({
      kind: 'conflict',
    });
    const created = await todos.create({ ...input, labelId: own.label.labelId });
    if (created.kind !== 'created') throw new Error('fixture');
    const archived = await todos.archive({
      todo: created.todo,
      callerSub: input.callerSub,
      callerMemberId: input.callerMemberId,
    });
    expect(archived?.status).toBe('ARCHIVED');
    await expect(
      todos.setLabel({
        todo: archived!,
        callerSub: input.callerSub,
        callerMemberId: input.callerMemberId,
        labelId: null,
      }),
    ).rejects.toThrow();
  });
});

function dynamoFixture() {
  const send = vi.fn().mockResolvedValue({});
  const repository = new DynamoHouseholdRepository(
    'table',
    { send } as unknown as DynamoDBClient,
    () => new Date(instant),
    () => 'todo-1',
  );
  return { send, todos: repository.todos };
}
function transaction(send: ReturnType<typeof vi.fn>) {
  const command = send.mock.calls.at(-1)![0] as TransactWriteItemsCommand;
  expect(command).toBeInstanceOf(TransactWriteItemsCommand);
  return command.input.TransactItems!;
}

describe('Todo DynamoDB adapter', () => {
  it('rechecks unchanged transaction guards on transient contention, never on an unknown outcome', async () => {
    const { send, todos } = dynamoFixture();
    send.mockRejectedValueOnce(
      new TransactionCanceledException({
        $metadata: {},
        message: 'concurrent write',
        CancellationReasons: [{ Code: 'None' }, { Code: 'TransactionConflict' }],
      }),
    );
    expect((await todos.create(input)).kind).toBe('created');
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0].input).toEqual(send.mock.calls[0]![0].input);
    send.mockClear().mockRejectedValueOnce(new Error('unknown outcome'));
    await expect(todos.create(input)).rejects.toThrow('unknown outcome');
    expect(send).toHaveBeenCalledTimes(1);
    const mixed = new TransactionCanceledException({
      $metadata: {},
      message: 'mixed cancellation',
      CancellationReasons: [{ Code: 'TransactionConflict' }, { Code: 'ValidationError' }],
    });
    send.mockClear().mockRejectedValueOnce(mixed);
    await expect(todos.create(input)).rejects.toBe(mixed);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('bounds contention retries and reads the winning receipt and canonical record', async () => {
    const { send, todos } = dynamoFixture();
    const first = await todos.create(input);
    const puts = transaction(send).flatMap((w) => w.Put?.Item ?? []);
    const receipt = puts.find((row) => row.sk?.S?.startsWith('IDEMPOTENCY#'));
    const todo = puts.find((row) => row.sk?.S === 'TODO#todo-1');
    const contention = new TransactionCanceledException({
      $metadata: {},
      message: 'contention',
      CancellationReasons: [{ Code: 'TransactionConflict' }],
    });
    send
      .mockClear()
      .mockRejectedValueOnce(contention)
      .mockRejectedValueOnce(contention)
      .mockRejectedValueOnce(contention)
      .mockResolvedValueOnce({ Item: receipt })
      .mockResolvedValueOnce({ Item: todo });
    expect(await todos.create(input)).toEqual({ ...first, kind: 'replayed' });
    expect(send.mock.calls.map(([command]) => command.constructor)).toEqual([
      TransactWriteItemsCommand,
      TransactWriteItemsCommand,
      TransactWriteItemsCommand,
      GetItemCommand,
      GetItemCommand,
    ]);
  });
  async function purgeFixture() {
    const { send, todos } = dynamoFixture();
    await todos.create(input);
    const puts = transaction(send).flatMap((w) => w.Put?.Item ?? []);
    const assignment = puts.find((row) => row.sk?.S?.startsWith('TODO_ASSIGNMENT#'));
    const todo = puts.find((row) => row.sk?.S === 'TODO#todo-1');
    send
      .mockClear()
      .mockResolvedValueOnce({ Items: [assignment] })
      .mockResolvedValueOnce({ Item: todo });
    const store = new DynamoConditionalRecordStore('table', { send } as unknown as DynamoDBClient);
    const step = childRemovalSteps.find((s) => s.kind === 'todos')!;
    const remove = () =>
      step.remove(store, {
        householdId: 'id-1',
        owner: 'owner',
        parentSubs: [input.callerSub],
        target: {
          memberId: 'id-3',
          sub: 'child-sub',
          username: 'child',
          role: 'child',
          activationState: 'ACTIVE',
        },
      });
    return { send, remove, puts, todo };
  }

  function canceled(code: string) {
    return new TransactionCanceledException({
      $metadata: {},
      message: 'condition',
      CancellationReasons: [{ Code: code }],
    });
  }
  it('conditions cascade deletion of every stored key on the inactive child and current removal owner', async () => {
    const { send, remove, puts } = await purgeFixture();
    await remove();
    const [query, read] = send.mock.calls.map(([call]) => call);
    expect(query).toBeInstanceOf(QueryCommand);
    expect(query.input.ExpressionAttributeValues[':prefix']).toEqual({
      S: 'TODO_ASSIGNMENT#id-3#',
    });
    expect(read).toBeInstanceOf(GetItemCommand);
    expect(read.input.ConsistentRead).toBe(true);
    const writes = transaction(send);
    const guard = writes.find((row) => row.ConditionCheck)!.ConditionCheck!;
    expect(guard.Key!.pk).toEqual({ S: 'USER#child-sub' });
    expect(Object.values(guard.ExpressionAttributeValues!)).toEqual(
      expect.arrayContaining([{ S: 'INACTIVE' }, { S: 'owner' }, { S: 'id-3' }, { S: 'id-1' }]),
    );
    expect(writes.flatMap((w) => w.Delete?.Key?.sk?.S ?? []).sort()).toEqual(
      puts.map((row) => row.sk?.S).sort(),
    );
  });
  it('retries explicit purge contention using unchanged ownership and deletion conditions', async () => {
    const { send, remove } = await purgeFixture();
    send.mockRejectedValueOnce(canceled('TransactionConflict'));
    await remove();
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls[2]![0].input).toEqual(send.mock.calls[3]![0].input);
  });
  it('bounds repeated purge contention and fails closed without a winning transition', async () => {
    const { send, remove, todo } = await purgeFixture();
    const contention = canceled('TransactionConflict');
    send
      .mockRejectedValueOnce(contention)
      .mockRejectedValueOnce(contention)
      .mockRejectedValueOnce(contention)
      .mockResolvedValueOnce({ Item: todo });
    await expect(remove()).rejects.toThrow();
    expect(
      send.mock.calls.filter(([cmd]) => cmd instanceof TransactWriteItemsCommand),
    ).toHaveLength(3);
  });
  it('does not retry an unknown purge outcome', async () => {
    const { send, remove } = await purgeFixture();
    const error = new Error('unknown outcome');
    send.mockRejectedValueOnce(error);
    await expect(remove()).rejects.toBe(error);
    expect(send).toHaveBeenCalledTimes(3);
  });
  it('rebuilds a purge for the same assignment after a confirmed completion won the race', async () => {
    const { send, remove, todo } = await purgeFixture();
    const completed = {
      ...todo,
      version: { N: '2' },
      status: { S: 'COMPLETE' },
      completedAt: { S: instant },
      completedBy: { S: assignee.callerSub },
    };
    send
      .mockRejectedValueOnce(canceled('ConditionalCheckFailed'))
      .mockResolvedValueOnce({ Item: completed });
    await remove();
    expect(send).toHaveBeenCalledTimes(5);
    expect(send.mock.calls[3]![0]).toBeInstanceOf(GetItemCommand);
    expect(send.mock.calls[3]![0].input.ConsistentRead).toBe(true);
    const first = send.mock.calls[2]![0].input.TransactItems;
    const retry = transaction(send);
    expect(retry[0]!.ConditionCheck).toEqual(first[0].ConditionCheck);
    expect(retry).toHaveLength(6);
    expect(retry.filter((w) => w.Delete?.Key?.sk?.S?.startsWith('HISTORY#'))).toHaveLength(2);
    const deletion = retry.find((item) => item.Delete?.Key?.sk?.S === 'TODO#todo-1')!.Delete!;
    expect(Object.values(deletion.ExpressionAttributeValues!)).toEqual(
      expect.arrayContaining([{ S: 'id-3' }, { N: '2' }, { S: 'COMPLETE' }]),
    );
    expect(retry.some((item) => item.Delete?.Key?.sk?.S?.startsWith('ACTIVE#'))).toBe(false);
  });
  it.each(['unchanged', 'missing', 'reassigned'] as const)(
    'rejects %s work after a failed conditional purge',
    async (state) => {
      const { send, remove, todo } = await purgeFixture();
      const reassigned = {
        ...todo,
        version: { N: '2' },
        status: { S: 'COMPLETE' },
        completedAt: { S: instant },
        completedBy: { S: input.callerSub },
        assigneeMemberId: { S: 'id-2' },
      };
      const current = { unchanged: todo, missing: undefined, reassigned }[state];
      send
        .mockRejectedValueOnce(canceled('ConditionalCheckFailed'))
        .mockResolvedValueOnce({ Item: current });
      await expect(remove()).rejects.toThrow();
      expect(
        send.mock.calls.filter(([cmd]) => cmd instanceof TransactWriteItemsCommand),
      ).toHaveLength(1);
    },
  );
  it('commits a unique receipt, canonical item and both projections under active membership checks', async () => {
    const { send, todos } = dynamoFixture();
    await todos.create(input);
    const writes = transaction(send);
    expect(writes).toHaveLength(6);
    const conditions = writes.flatMap((w) => w.ConditionCheck ?? []);
    expect(conditions.map((c) => c.Key!.sk!.S).sort()).toEqual(['MEMBER#id-2', 'MEMBER#id-3']);
    for (const condition of conditions) {
      expect(Object.values(condition.ExpressionAttributeNames!)).toContain('activationState');
      expect(Object.values(condition.ExpressionAttributeValues!)).toContainEqual({ S: 'ACTIVE' });
    }
    const puts = writes.flatMap((w) => w.Put ?? []);
    for (const put of puts) {
      expect(put.ConditionExpression).toContain('attribute_not_exists');
      expect(put.Item!.pk).toEqual({ S: 'HOUSEHOLD#id-1' });
    }
    expect(puts.map((put) => put.Item!.sk!.S)).toEqual(
      expect.arrayContaining([
        'TODO#todo-1',
        `ACTIVE#TODO#id-3#${instant}#todo-1`,
        'TODO_ASSIGNMENT#id-3#todo-1',
        expect.stringMatching(/^IDEMPOTENCY#TODO#[a-f0-9]{64}$/),
      ]),
    );
    expect(JSON.stringify(writes)).not.toContain(input.idempotencyKey);
    const self = { ...input, assigneeMemberId: input.callerMemberId, dueDate: undefined };
    await todos.create(self);
    const selfWrites = transaction(send);
    expect(selfWrites.filter((w) => w.ConditionCheck)).toHaveLength(1);
    expect(JSON.stringify(selfWrites)).not.toContain('dueDate');
  });

  it('uses strong paginated scoped queries and rejects inconsistent projected ownership', async () => {
    const { send, todos } = dynamoFixture();
    await todos.create(input);
    const item = transaction(send).find((w) => w.Put?.Item?.sk?.S?.startsWith('ACTIVE#'))!.Put!
      .Item!;
    const cursor = { pk: item.pk, sk: item.sk };
    const later = {
      ...item,
      todoId: { S: 'todo-2' },
      sk: { S: `ACTIVE#TODO#id-3#${instant}#todo-2` },
    };
    const after = 'ACTIVE#TODO#id-3#2026-01-01T00:00:00.000Z#earlier';
    send
      .mockClear()
      .mockResolvedValueOnce({ Items: [item], LastEvaluatedKey: cursor })
      .mockResolvedValueOnce({ Items: [later], LastEvaluatedKey: { pk: later.pk, sk: later.sk } });
    const active = await todos.listActive('id-1', 'id-3', { after, limit: 2 });
    expect(active.map((t) => t.todoId)).toEqual(['todo-1', 'todo-2']);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]![0].input.ExclusiveStartKey).toEqual({
      pk: { S: 'HOUSEHOLD#id-1' },
      sk: { S: after },
    });
    expect(send.mock.calls.map(([command]) => command.input.Limit)).toEqual([2, 1]);
    for (const [query] of send.mock.calls) {
      expect(query).toBeInstanceOf(QueryCommand);
      expect(query.input).toMatchObject({
        ConsistentRead: true,
        ExpressionAttributeValues: {
          ':pk': { S: 'HOUSEHOLD#id-1' },
          ':prefix': { S: 'ACTIVE#TODO#id-3#' },
        },
      });
    }
    expect(send.mock.calls[1]![0].input.ExclusiveStartKey).toEqual(cursor);
    send.mockResolvedValueOnce({ Items: [{ ...item, assigneeMemberId: { S: 'id-9' } }] });
    await expect(todos.listActive('id-1', 'id-3')).rejects.toThrow();
    send.mockResolvedValueOnce({ Item: { ...item, householdId: { S: 'id-999' } } });
    await expect(todos.get('id-1', 'todo-1')).rejects.toThrow();
  });

  it('conditions the versioned state transition and active projection removal in one transaction', async () => {
    const { send, todos } = dynamoFixture();
    const created = await todos.create(input);
    if (created.kind !== 'created') throw new Error('fixture');
    const todo: ActiveTodoRecord = created.todo;
    const completed = await todos.complete({ todo, ...assignee });
    expect(completed).toMatchObject({ completedAt: instant, completedBy: 'child-sub', version: 2 });
    const writes = transaction(send);
    expect(writes).toHaveLength(5);
    expect(writes.flatMap((w) => w.Put?.Item?.sk?.S ?? [])).toEqual([
      historyKey(completed!).sk,
      historyKey(completed!, assignee.callerMemberId).sk,
    ]);
    const update = writes.find((w) => w.Update)!.Update!;
    expect(update.Key!.sk).toEqual({ S: 'TODO#todo-1' });
    expect(Object.values(update.ExpressionAttributeNames!)).toEqual(
      expect.arrayContaining([
        'status',
        'version',
        'assigneeMemberId',
        'completedAt',
        'completedBy',
      ]),
    );
    expect(Object.values(update.ExpressionAttributeValues!)).toEqual(
      expect.arrayContaining([{ S: 'ACTIVE' }, { N: '1' }, { S: 'COMPLETE' }, { N: '2' }]),
    );
    expect(writes.find((w) => w.Delete)!.Delete!.Key!.sk!.S).toBe(
      `ACTIVE#TODO#id-3#${instant}#todo-1`,
    );
    send.mockRejectedValueOnce(
      new TransactionCanceledException({
        $metadata: {},
        message: 'conditional',
        CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
      }),
    );
    expect(await todos.complete({ todo, ...assignee })).toBeNull();
  });
});
const parent = {
  callerMemberId: input.callerMemberId,
  callerSub: input.callerSub,
};
async function createFixture() {
  const repository = await fixture();
  const { todos } = repository;
  const result = await todos.create(input);
  if (result.kind !== 'created') throw new Error('fixture');
  return { repository, todos, todo: result.todo };
}
describe('Todo label DynamoDB adapter', () => {
  it('conditions label existence and writes label projections in the same transaction', async () => {
    const { send, todos } = dynamoFixture();
    expect((await todos.createLabel('id-1', 'Bedtime')).kind).toBe('created');
    send.mockClear();
    expect((await todos.create({ ...input, labelId: 'todo-1' })).kind).toBe('created');
    const writes = transaction(send);
    const condition = writes.find(
      (write) => write.ConditionCheck?.Key?.sk?.S === 'LABEL#todo-1',
    )?.ConditionCheck;
    expect(condition).toBeDefined();
    expect(Object.values(condition!.ExpressionAttributeValues!)).toContainEqual({ S: 'todo-1' });
    const puts = writes.flatMap((write) => write.Put?.Item ?? []);
    expect(puts.map((item) => item.sk?.S)).toContain(
      `ACTIVE_LABEL#TODO#todo-1#id-3#${instant}#todo-1`,
    );
    expect(puts.find((item) => item.sk?.S === 'TODO#todo-1')?.labelId).toEqual({ S: 'todo-1' });
  });
});

describe('Todo lifecycle storage', () => {
  it('moves assignment and purge keys atomically, clears date and preserves original creation replay', async () => {
    const { todos, todo, repository } = await createFixture();
    const edit = {
      title: '  Reassigned  ',
      assigneeMemberId: parent.callerMemberId,
    };
    const changed = await todos.edit({ todo, ...parent, input: edit });
    expect(changed).toEqual({
      ...todo,
      title: 'Reassigned',
      assigneeMemberId: parent.callerMemberId,
      dueDate: undefined,
      version: 2,
    });
    expect(changed).not.toHaveProperty('dueDate');
    expect(await todos.listActive(input.householdId, assignee.callerMemberId)).toEqual([]);
    expect(await todos.listActive(input.householdId, parent.callerMemberId)).toEqual([changed]);
    expect(await todos.findCreateReplay(input)).toEqual({
      kind: 'replayed',
      todo: changed,
    });
    expect(await todos.edit({ todo, ...parent, input: edit })).toBeNull();
    const context = await removalContext(repository);
    await repository.childRemoval.begin(context);
    expect(await todos.edit({ todo: changed!, ...parent, input })).toBeNull();
    await repository.childRemoval.purge(context);
    expect(await todos.listActive(input.householdId)).toEqual([changed]);
  });
  it('commits a single version and projection for competing edits, completion and archival', async () => {
    const { todos, todo } = await createFixture();
    const results = await Promise.all([
      todos.edit({ todo, ...parent, input: { ...input, title: 'First' } }),
      todos.edit({ todo, ...parent, input: { ...input, title: 'Second' } }),
      todos.complete({ todo, ...assignee }),
      todos.archive({ todo, ...parent }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect([
      ...(await todos.listHistory(input.householdId)),
      ...(await todos.listActive(input.householdId)),
    ]).toEqual(results.filter(Boolean));
  });
  it('sorts newest first across assignments, scopes the cursor, and keeps a stable tie break', async () => {
    let t = Date.parse(instant);
    const { todos } = await fixture(() => new Date(t));
    for (const key of ['first', 'second', 'third']) {
      const created = await todos.create({
        ...input,
        idempotencyKey: key,
        title: key,
        assigneeMemberId: key === 'third' ? parent.callerMemberId : assignee.callerMemberId,
      });
      if (created.kind !== 'created') throw new Error('fixture');
      if (key === 'third') t += 60_000;
      await todos.archive({ todo: created.todo, ...parent });
    }
    const all = await todos.listHistory(input.householdId);
    expect(all.map((row) => row.title)).toEqual(['third', 'first', 'second']);
    const scoped = await todos.listHistory(input.householdId, assignee.callerMemberId, {
      limit: 1,
    });
    expect(scoped).toEqual([all[1]]);
    const after = historyKey(scoped[0]!, assignee.callerMemberId).sk;
    await todos.restore({ todo: scoped[0]!, ...parent });
    expect(
      await todos.listHistory(input.householdId, assignee.callerMemberId, {
        after,
        limit: 1,
      }),
    ).toEqual([all[2]]);
    await expect(
      todos.listHistory(input.householdId, undefined, { after, limit: 1 }),
    ).rejects.toThrow();
  });
  it('restores active and completed states, retaining completion until reopen even at identical timestamps', async () => {
    const { todos, todo } = await createFixture();
    const archived = await todos.archive({ todo, ...parent });
    expect(archived).toMatchObject({
      preArchiveStatus: 'ACTIVE',
      archivedAt: instant,
      archivedBy: parent.callerSub,
    });
    expect(await todos.listActive(input.householdId)).toEqual([]);
    expect(await todos.listHistory(input.householdId)).toEqual([archived]);
    expect(await todos.delete({ todo, ...parent })).toBe(false);
    const active = await todos.restore({ todo: archived!, ...parent });
    expect(active).toEqual({ ...todo, version: 3 });
    if (active?.status !== 'ACTIVE') throw new Error('fixture');
    const done = await todos.complete({ todo: active, ...assignee });
    const stored = await todos.archive({ todo: done!, ...parent });
    expect(stored).toMatchObject({
      completedBy: assignee.callerSub,
      preArchiveStatus: 'COMPLETE',
    });
    expect(await todos.listHistory(input.householdId)).toEqual([stored]);
    const restored = await todos.restore({ todo: stored!, ...parent });
    expect(restored).toEqual({ ...done, version: 6 });
    expect(await todos.listHistory(input.householdId)).toEqual([restored]);
    if (restored?.status !== 'COMPLETE') throw new Error('fixture');
    const reopened = await todos.reopen({ todo: restored, ...assignee });
    expect(reopened).toEqual({ ...todo, version: 7 });
    expect(await todos.listHistory(input.householdId)).toEqual([]);
    expect(await todos.listActive(input.householdId)).toEqual([reopened]);
  });
  it.each(['active', 'complete', 'archived'])(
    'deletes %s work, retains a full audit and blocks replay until account purge',
    async (status) => {
      const { repository, todos, todo } = await createFixture();
      const complete = status === 'active' ? null : await todos.complete({ todo, ...assignee });
      const record =
        status === 'archived'
          ? await todos.archive({ todo: complete!, ...parent })
          : (complete ?? todo);
      expect(await todos.delete({ todo: record!, ...parent })).toBe(true);
      expect(await todos.delete({ todo: record!, ...parent })).toBe(false);
      expect(await todos.get(input.householdId, todo.todoId)).toBeNull();
      expect(await todos.listActive(input.householdId)).toEqual([]);
      expect(await todos.listHistory(input.householdId)).toEqual([]);
      expect(await todos.findCreateReplay(input)).toEqual({
        kind: 'idempotency-conflict',
      });
      expect(await todos.create(input)).toEqual({
        kind: 'idempotency-conflict',
      });
      // Read raw local rows only in this storage boundary test. Product repositories have no audit accessor.
      const rows = Array.from(repository['pendingRows'].values());
      expect(rows).toContainEqual(
        expect.objectContaining({
          ...record,
          deletedBy: parent.callerSub,
          deletedAt: instant,
        }),
      );
      const context = await removalContext(repository);
      await repository.childRemoval.begin(context);
      await repository.childRemoval.purge(context);
      expect(await todos.findCreateReplay(input)).toBeNull();
      expect(JSON.stringify([...repository['pendingRows']])).not.toContain(todo.todoId);
    },
  );
  it('blocks lifecycle writes after deactivation and purges both archived projections', async () => {
    const { repository, todos, todo } = await createFixture();
    const archived = await todos.archive({ todo, ...parent });
    const context = await removalContext(repository);
    await repository.childRemoval.begin(context);
    expect(await todos.restore({ todo: archived!, ...parent })).toBeNull();
    expect(await todos.delete({ todo: archived!, ...parent })).toBe(false);
    await repository.childRemoval.purge(context);
    expect(await todos.listHistory(input.householdId)).toEqual([]);
    expect(await todos.listHistory(input.householdId, assignee.callerMemberId)).toEqual([]);
    expect(JSON.stringify([...repository['pendingRows']])).not.toContain(todo.todoId);
  });
});
async function removalContext(repository: InMemoryHouseholdRepository) {
  const target = await repository.getHouseholdMemberTarget(
    input.householdId,
    assignee.callerMemberId,
  );
  return {
    target: target!,
    householdId: input.householdId,
    owner: 'owner',
    parentSubs: [parent.callerSub],
  };
}
describe('history migration and removal recovery', () => {
  it('repairs legacy completions per household, tolerates retries and rejects late writes', async () => {
    const { repository, todos, todo } = await createFixture();
    const done = await todos.complete({ todo, ...assignee });
    const store = repository['recordStore'];
    const removeProjections = () =>
      store.transact(
        [undefined, input.assigneeMemberId].map((scope) => ({
          key: historyKey(done!, scope),
          expected: { version: 2 },
          delete: true,
        })),
      );
    await removeProjections();
    await backfillCompletionHistory(store, 'another');
    expect(await todos.listHistory(input.householdId)).toEqual([]);
    await backfillCompletionHistory(store, input.householdId);
    await backfillCompletionHistory(store, input.householdId);
    expect(await todos.listHistory(input.householdId)).toEqual([done]);
    expect(await todos.listHistory(input.householdId, input.assigneeMemberId)).toEqual([done]);
    await removeProjections();
    const context = await removalContext(repository);
    await repository.childRemoval.begin(context);
    await expect(backfillCompletionHistory(store, input.householdId)).rejects.toThrow();
    expect(await todos.listHistory(input.householdId)).toEqual([]);
    await repository.childRemoval.purge(context);
    expect(await todos.get(input.householdId, todo.todoId)).toBeNull();
  });
  it('preserves the removal boundary after a failed audit purge and resumes cleanly', async () => {
    const { repository, todos, todo } = await createFixture();
    const context = await removalContext(repository);
    await todos.delete({ todo, ...parent });
    await repository.childRemoval.begin(context);
    const store = repository['recordStore'];
    const step = childRemovalSteps.find((s) => s.kind === 'todos')!;
    await expect(step.remove({ ...store, transact: async () => false }, context)).rejects.toThrow();
    expect(await todos.findCreateReplay(input)).toEqual({
      kind: 'idempotency-conflict',
    });
    await repository.childRemoval.purge(context);
    expect(JSON.stringify([...repository['pendingRows']])).not.toContain(todo.todoId);
  });
});

it.each(['live', 'deleted'])(
  'blocks replay after a reassigned %s Todo is purged with its new assignee',
  async (state) => {
    const repository = await fixture();
    const { todos } = repository;
    const original = { ...input, assigneeMemberId: parent.callerMemberId };
    const created = await todos.create(original);
    if (created.kind !== 'created') throw new Error('fixture');
    const changed = await todos.edit({ ...parent, todo: created.todo, input });
    expect(changed).toMatchObject({ assigneeMemberId: input.assigneeMemberId });
    if (state === 'deleted') expect(await todos.delete({ ...parent, todo: changed! })).toBe(true);
    const context = await removalContext(repository);
    await repository.childRemoval.begin(context);
    await repository.childRemoval.purge(context);
    expect(await todos.findCreateReplay(original)).toEqual({ kind: 'idempotency-conflict' });
    expect(await todos.create(original)).toEqual({ kind: 'idempotency-conflict' });
    expect(await todos.listActive(input.householdId)).toEqual([]);
    expect(
      [...repository['pendingRows']].filter(([key]) => key.includes('IDEMPOTENCY#TODO#')),
    ).toEqual([[expect.stringMatching(/IDEMPOTENCY#TODO#[a-f0-9]{64}$/), {}]]);
    expect(JSON.stringify([...repository['pendingRows']])).not.toContain(created.todo.todoId);
    expect((await todos.create({ ...original, idempotencyKey: 'new' })).kind).toBe('created');
  },
);
