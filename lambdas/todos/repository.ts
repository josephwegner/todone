import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import {
  TodoApi,
  TodoStatus,
  isTodoIdentifier,
  isValidDueDate,
  isValidTodoLabelName,
  isValidTodoTitle,
  normalizeTodoLabelName,
  todoLabelComparisonKey,
  type CreateTodoInput,
  type EditTodoInput,
  type TodoLabel,
} from '../../shared/todoContract';
import type { ChildRemovalContext } from '../households/childRemoval';
import { MembershipActivationState } from '../households/constants';
import {
  householdKey,
  householdMemberKey,
  membershipLookupKey,
  type HouseholdStorageKey,
} from '../households/keys';
import {
  digestInput,
  PendingParentFailure,
  type ConditionalRecordStore,
  type ConditionalRecordWrite,
  type HouseholdRecordValue,
  type QueryPage,
} from '../households/pendingParents';

interface TodoFields extends CreateTodoInput {
  householdId: string;
  todoId: string;
  version: number;
  createdAt: string;
  createdBy: string;
}
export interface ActiveTodoRecord extends TodoFields {
  status: typeof TodoStatus.active;
}
export interface CompletedTodoRecord extends TodoFields {
  status: typeof TodoStatus.complete;
  completedAt: string;
  completedBy: string;
}
export interface ArchivedTodoRecord extends TodoFields {
  status: typeof TodoStatus.archived;
  preArchiveStatus: typeof TodoStatus.active | typeof TodoStatus.complete;
  archivedAt: string;
  archivedBy: string;
  completedAt?: string;
  completedBy?: string;
}
export type HistoryTodoRecord = CompletedTodoRecord | ArchivedTodoRecord;
export type TodoRecord = ActiveTodoRecord | HistoryTodoRecord;
export interface LabelRecord extends TodoLabel {
  householdId: string;
  comparisonKey: string;
}
export type CreateLabelResult =
  { kind: 'created'; label: LabelRecord } | { kind: 'duplicate' } | { kind: 'conflict' };

interface Actor {
  callerSub: string;
  callerMemberId: string;
}
export interface TodoCreateRequest extends CreateTodoInput, Actor {
  householdId: string;
  idempotencyKey: string;
}
type CreateReplay = { kind: 'replayed'; todo: TodoRecord } | { kind: 'idempotency-conflict' };
type CreateResult =
  CreateReplay | { kind: 'created'; todo: ActiveTodoRecord } | { kind: 'conflict' };

const INVALID_RECORD = 'TODO_RECORD_INCONSISTENT';
function requireInvariant(condition: unknown): asserts condition {
  if (!condition) throw new Error(INVALID_RECORD);
}

function recordKey(householdId: string, sk: string): HouseholdStorageKey {
  return { pk: householdKey(householdId).pk, sk };
}
const TODO_PREFIX = 'TODO#';
const LABEL_PREFIX = 'LABEL#';
function auditKey(householdId: string, todoId: string) {
  requireInvariant(isTodoIdentifier(todoId));
  return recordKey(householdId, `AUDIT#TODO#${todoId}`);
}
function labelKey(householdId: string, labelId: string) {
  requireInvariant(isTodoIdentifier(labelId));
  return recordKey(householdId, LABEL_PREFIX + labelId);
}
function labelUniqueKey(householdId: string, comparisonKey: string) {
  requireInvariant(comparisonKey.length > 0);
  return recordKey(householdId, `LABEL_UNIQUE#${comparisonKey}`);
}
function labelSuggestionKey(householdId: string, comparisonKey: string, labelId: string) {
  requireInvariant(comparisonKey.length > 0 && isTodoIdentifier(labelId));
  return recordKey(householdId, `LABEL_SUGGEST#${comparisonKey}#${labelId}`);
}
function labelSuggestionPrefix(prefix: string) {
  return `LABEL_SUGGEST#${prefix}`;
}
export function historyPrefix(memberId?: string) {
  if (memberId === undefined) return 'HISTORY#TODO#ALL#';
  requireInvariant(isTodoIdentifier(memberId));
  return `HISTORY#TODO#MEMBER#${memberId}#`;
}
function historyPosition(todo: HistoryTodoRecord) {
  const time = todo.status === TodoStatus.archived ? todo.archivedAt : todo.completedAt;
  // Invert milliseconds so ascending sort-key queries page newest first.
  return (Number.MAX_SAFE_INTEGER - Date.parse(time)).toString().padStart(16, '0');
}
export function historyKey(todo: HistoryTodoRecord, memberId?: string) {
  const descending = historyPosition(todo);
  return recordKey(todo.householdId, `${historyPrefix(memberId)}${descending}#${todo.todoId}`);
}
export function historyLabelPrefix(labelId: string, memberId?: string) {
  requireInvariant(isTodoIdentifier(labelId));
  if (memberId === undefined) return `HISTORY_LABEL#TODO#ALL#${labelId}#`;
  requireInvariant(isTodoIdentifier(memberId));
  return `HISTORY_LABEL#TODO#MEMBER#${labelId}#${memberId}#`;
}
export function historyLabelKey(todo: HistoryTodoRecord, memberId?: string) {
  requireInvariant(todo.labelId !== undefined);
  const descending = historyPosition(todo);
  return recordKey(
    todo.householdId,
    `${historyLabelPrefix(todo.labelId, memberId)}${descending}#${todo.todoId}`,
  );
}
function todoKey(householdId: string, todoId: string) {
  requireInvariant(isTodoIdentifier(todoId));
  return recordKey(householdId, TODO_PREFIX + todoId);
}
export function activePrefix(memberId?: string) {
  const prefix = 'ACTIVE#TODO#';
  if (memberId === undefined) return prefix;
  requireInvariant(isTodoIdentifier(memberId));
  return `${prefix}${memberId}#`;
}
export function activeKey(todo: TodoFields) {
  return recordKey(
    todo.householdId,
    `${activePrefix(todo.assigneeMemberId)}${todo.createdAt}#${todo.todoId}`,
  );
}
export function activeLabelPrefix(labelId: string, memberId?: string) {
  requireInvariant(isTodoIdentifier(labelId));
  const base = `ACTIVE_LABEL#TODO#${labelId}#`;
  if (memberId === undefined) return base;
  requireInvariant(isTodoIdentifier(memberId));
  return `${base}${memberId}#`;
}
export function activeLabelKey(todo: TodoFields) {
  requireInvariant(todo.labelId !== undefined);
  return recordKey(
    todo.householdId,
    `${activeLabelPrefix(todo.labelId, todo.assigneeMemberId)}${todo.createdAt}#${todo.todoId}`,
  );
}
const MOVED_ASSIGNMENT = 1;
function assignmentPrefix(memberId: string) {
  requireInvariant(isTodoIdentifier(memberId));
  return `TODO_ASSIGNMENT#${memberId}#`;
}
function assignmentKey(todo: TodoFields) {
  return recordKey(todo.householdId, `${assignmentPrefix(todo.assigneeMemberId)}${todo.todoId}`);
}
function receiptKey(householdId: string, receiptId: string) {
  requireInvariant(/^[a-f0-9]{64}$/.test(receiptId));
  return recordKey(householdId, `IDEMPOTENCY#TODO#${receiptId}`);
}
function createReceipt(input: TodoCreateRequest) {
  const receiptId = digestInput(input.callerSub, TodoApi.create, input.idempotencyKey);
  const digest = digestInput(
    input.householdId,
    input.callerMemberId,
    input.assigneeMemberId,
    input.title.trim(),
    input.dueDate ?? '',
    ...(input.labelId === undefined ? [] : [input.labelId]),
  );
  return { receiptId, digest, key: receiptKey(input.householdId, receiptId) };
}

function validInstant(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}
function readTodo(householdId: string, row: HouseholdRecordValue): TodoRecord {
  const {
    todoId,
    assigneeMemberId,
    title,
    dueDate,
    version,
    createdBy,
    createdAt,
    status,
    completedBy,
    completedAt,
    archivedBy,
    archivedAt,
    preArchiveStatus,
    labelId,
  } = row;
  requireInvariant(
    row.householdId === householdId &&
      row.pk === householdKey(householdId).pk &&
      isTodoIdentifier(todoId) &&
      isTodoIdentifier(assigneeMemberId) &&
      isValidTodoTitle(title) &&
      title.trim() === title &&
      (dueDate === undefined || isValidDueDate(dueDate)) &&
      (labelId === undefined || isTodoIdentifier(labelId)) &&
      typeof version === 'number' &&
      Number.isSafeInteger(version) &&
      version > 0 &&
      typeof createdBy === 'string' &&
      createdBy &&
      validInstant(createdAt),
  );
  const fields = {
    householdId,
    todoId,
    assigneeMemberId,
    title,
    version,
    createdBy,
    createdAt,
    ...(dueDate === undefined ? {} : { dueDate }),
    ...(labelId === undefined ? {} : { labelId }),
  };
  if (status === TodoStatus.archived) {
    requireInvariant(typeof archivedBy === 'string' && archivedBy && validInstant(archivedAt));
    if (preArchiveStatus === TodoStatus.active) {
      requireInvariant(completedAt === undefined && completedBy === undefined);
      return { ...fields, status, archivedBy, archivedAt, preArchiveStatus };
    }
    requireInvariant(
      preArchiveStatus === TodoStatus.complete &&
        typeof completedBy === 'string' &&
        completedBy &&
        validInstant(completedAt),
    );
    return {
      ...fields,
      status,
      archivedBy,
      archivedAt,
      preArchiveStatus,
      completedBy,
      completedAt,
    };
  }
  requireInvariant(
    archivedAt === undefined && archivedBy === undefined && preArchiveStatus === undefined,
  );
  if (status === TodoStatus.active) {
    requireInvariant(completedAt === undefined && completedBy === undefined);
    return { ...fields, status };
  }
  requireInvariant(
    status === TodoStatus.complete &&
      typeof completedBy === 'string' &&
      completedBy &&
      validInstant(completedAt),
  );
  return { ...fields, status, completedAt, completedBy };
}

function readLabel(householdId: string, row: HouseholdRecordValue): LabelRecord {
  const { labelId, displayName, comparisonKey } = row;
  requireInvariant(
    row.householdId === householdId &&
      row.pk === householdKey(householdId).pk &&
      isTodoIdentifier(labelId) &&
      isValidTodoLabelName(displayName) &&
      displayName === normalizeTodoLabelName(displayName) &&
      typeof comparisonKey === 'string' &&
      comparisonKey === todoLabelComparisonKey(displayName),
  );
  return { householdId, labelId, displayName, comparisonKey };
}

// DynamoDB disallows two operations on the same item. The caller may also be the assignee.
function activeMemberGuards(
  householdId: string,
  assigneeMemberId: string,
  actor: Actor,
): ConditionalRecordWrite[] {
  const guards: ConditionalRecordWrite[] = [
    {
      key: householdMemberKey(householdId, actor.callerMemberId),
      expected: {
        activationState: MembershipActivationState.active,
        memberId: actor.callerMemberId,
        sub: actor.callerSub,
      },
    },
  ];
  if (assigneeMemberId !== actor.callerMemberId) {
    guards.push({
      key: householdMemberKey(householdId, assigneeMemberId),
      expected: { activationState: MembershipActivationState.active, memberId: assigneeMemberId },
    });
  }
  return guards;
}

function versionGuard({ status, version, assigneeMemberId }: TodoRecord) {
  return { status, version, assigneeMemberId };
}
function projectionKeys(todo: TodoRecord) {
  if (todo.status === TodoStatus.active) {
    return todo.labelId === undefined ? [activeKey(todo)] : [activeKey(todo), activeLabelKey(todo)];
  }
  const keys = [historyKey(todo), historyKey(todo, todo.assigneeMemberId)];
  if (todo.labelId !== undefined)
    keys.push(historyLabelKey(todo), historyLabelKey(todo, todo.assigneeMemberId));
  return keys;
}
// Replace overlapping keys in place (e.g. archive in the same millisecond as completion).
function projections(before: TodoRecord, after?: TodoRecord): ConditionalRecordWrite[] {
  const changes = new Map<string, ConditionalRecordWrite>();
  for (const key of projectionKeys(before)) {
    changes.set(key.sk, {
      key,
      expected: { todoId: before.todoId, version: before.version },
      delete: true,
    });
  }
  if (after)
    for (const key of projectionKeys(after)) {
      changes.set(key.sk, {
        key,
        expected: changes.get(key.sk)?.expected ?? { pk: undefined },
        put: { ...after },
      });
    }
  return [...changes.values()];
}
function nextFields(todo: TodoRecord): TodoFields {
  const {
    todoId,
    householdId,
    createdAt,
    createdBy,
    title,
    dueDate,
    assigneeMemberId,
    labelId,
    version,
  } = todo;
  return {
    todoId,
    householdId,
    createdAt,
    createdBy,
    title,
    assigneeMemberId,
    version: version + 1,
    ...(dueDate === undefined ? {} : { dueDate }),
    ...(labelId === undefined ? {} : { labelId }),
  };
}

/** DynamoDB may cancel a competing transaction before its winner is readable.
 * Retry only explicit contention with the same conditions, then use the normal conflict readback. */
async function writeTodo(
  store: ConditionalRecordStore,
  writes: ConditionalRecordWrite[],
): Promise<boolean> {
  for (const waitMs of [0, 25, 75]) {
    if (waitMs) await delay(waitMs);
    try {
      return await store.transact(writes);
    } catch (error) {
      if (!(error instanceof TransactionCanceledException)) throw error;
      const reasons = error.CancellationReasons;
      if (
        !reasons?.some(({ Code }) => Code === 'TransactionConflict') ||
        reasons.some(({ Code }) => Code !== 'TransactionConflict' && Code !== 'None')
      )
        throw error;
    }
  }
  return false;
}

export class TodoRepository {
  constructor(
    private readonly store: ConditionalRecordStore,
    private readonly id: () => string = randomUUID,
    private readonly now = () => new Date(),
  ) {}

  async get(householdId: string, todoId: string): Promise<TodoRecord | null> {
    const key = todoKey(householdId, todoId);
    const row = await this.store.read(key);
    if (!row) return null;
    requireInvariant(row.sk === key.sk && row.todoId === todoId);
    return readTodo(householdId, row);
  }

  async getLabel(householdId: string, labelId: string): Promise<LabelRecord | null> {
    if (!isTodoIdentifier(labelId)) return null;
    const key = labelKey(householdId, labelId);
    const row = await this.store.read(key);
    if (!row) return null;
    requireInvariant(row.sk === key.sk && row.labelId === labelId);
    return readLabel(householdId, row);
  }

  private async findLabelByComparisonKey(
    householdId: string,
    comparisonKey: string,
  ): Promise<LabelRecord | null> {
    const unique = await this.store.read(labelUniqueKey(householdId, comparisonKey));
    if (!unique) return null;
    requireInvariant(
      unique.householdId === householdId &&
        unique.comparisonKey === comparisonKey &&
        isTodoIdentifier(unique.labelId),
    );
    return this.getLabel(householdId, unique.labelId);
  }

  async listLabels(householdId: string): Promise<LabelRecord[]> {
    requireInvariant(this.store.query);
    const rows = await this.store.query(householdKey(householdId).pk, LABEL_PREFIX);
    const labels = rows.map((row) => readLabel(householdId, row));
    return labels.sort(
      (a, b) =>
        a.comparisonKey.localeCompare(b.comparisonKey) || a.labelId.localeCompare(b.labelId),
    );
  }

  async suggestLabels(householdId: string, prefix: string): Promise<LabelRecord[]> {
    requireInvariant(this.store.query);
    const normalizedPrefix = normalizeTodoLabelName(prefix).toLowerCase();
    requireInvariant([...normalizedPrefix].length <= 40);
    const rows = await this.store.query(
      householdKey(householdId).pk,
      labelSuggestionPrefix(normalizedPrefix),
    );
    const labels = rows.map((row) => {
      const label = readLabel(householdId, row);
      requireInvariant(label.comparisonKey.startsWith(normalizedPrefix));
      return label;
    });
    return labels.sort(
      (a, b) =>
        a.comparisonKey.localeCompare(b.comparisonKey) || a.labelId.localeCompare(b.labelId),
    );
  }

  async createLabel(householdId: string, displayName: string): Promise<CreateLabelResult> {
    requireInvariant(
      isValidTodoLabelName(displayName) && displayName === normalizeTodoLabelName(displayName),
    );
    const comparisonKey = todoLabelComparisonKey(displayName);
    const existing = await this.findLabelByComparisonKey(householdId, comparisonKey);
    if (existing) return { kind: 'duplicate' };
    const label: LabelRecord = {
      householdId,
      labelId: this.id(),
      displayName,
      comparisonKey,
    };
    const absent = { pk: undefined };
    const value = {
      householdId,
      labelId: label.labelId,
      displayName: label.displayName,
      comparisonKey: label.comparisonKey,
    };
    const created = await writeTodo(this.store, [
      { key: labelKey(householdId, label.labelId), expected: absent, put: value },
      { key: labelUniqueKey(householdId, comparisonKey), expected: absent, put: value },
      {
        key: labelSuggestionKey(householdId, comparisonKey, label.labelId),
        expected: absent,
        put: value,
      },
    ]);
    if (created) return { kind: 'created', label };
    if (await this.findLabelByComparisonKey(householdId, comparisonKey))
      return { kind: 'duplicate' };
    return { kind: 'conflict' };
  }

  async listUsedLabelIds(householdId: string, memberId: string): Promise<Set<string>> {
    requireInvariant(this.store.query);
    const pk = householdKey(householdId).pk;
    const [active, history] = await Promise.all([
      this.store.query(pk, activePrefix(memberId)),
      this.store.query(pk, historyPrefix(memberId)),
    ]);
    const used = new Set<string>();
    for (const row of [...active, ...history]) {
      const todo = readTodo(householdId, row);
      if (todo.labelId !== undefined) used.add(todo.labelId);
    }
    return used;
  }

  async listActive(
    householdId: string,
    assigneeMemberId?: string,
    page?: QueryPage,
    labelId?: string,
  ): Promise<ActiveTodoRecord[]> {
    requireInvariant(this.store.query);
    if (labelId !== undefined) requireInvariant(isTodoIdentifier(labelId));
    const prefix =
      labelId === undefined
        ? activePrefix(assigneeMemberId)
        : activeLabelPrefix(labelId, assigneeMemberId);
    if (page)
      requireInvariant(
        Number.isSafeInteger(page.limit) &&
          page.limit > 0 &&
          (page.after === undefined || page.after.startsWith(prefix)),
      );
    const rows = await this.store.query(householdKey(householdId).pk, prefix, page);
    return rows.map((row) => {
      const todo = readTodo(householdId, row);
      const expected = labelId === undefined ? activeKey(todo).sk : activeLabelKey(todo).sk;
      requireInvariant(
        todo.status === TodoStatus.active &&
          row.sk === expected &&
          (labelId === undefined || todo.labelId === labelId) &&
          (assigneeMemberId === undefined || todo.assigneeMemberId === assigneeMemberId),
      );
      return todo;
    });
  }

  async listHistory(
    householdId: string,
    assigneeMemberId?: string,
    page?: QueryPage,
    labelId?: string,
  ): Promise<HistoryTodoRecord[]> {
    requireInvariant(this.store.query);
    if (labelId !== undefined) requireInvariant(isTodoIdentifier(labelId));
    const prefix =
      labelId === undefined
        ? historyPrefix(assigneeMemberId)
        : historyLabelPrefix(labelId, assigneeMemberId);
    if (page)
      requireInvariant(
        Number.isSafeInteger(page.limit) &&
          page.limit > 0 &&
          (page.after === undefined || page.after.startsWith(prefix)),
      );
    const rows = await this.store.query(householdKey(householdId).pk, prefix, page);
    return rows.map((row) => {
      const todo = readTodo(householdId, row);
      requireInvariant(todo.status !== TodoStatus.active);
      const expected =
        labelId === undefined
          ? historyKey(todo, assigneeMemberId).sk
          : historyLabelKey(todo, assigneeMemberId).sk;
      requireInvariant(
        row.sk === expected &&
          (labelId === undefined || todo.labelId === labelId) &&
          (assigneeMemberId === undefined || todo.assigneeMemberId === assigneeMemberId),
      );
      return todo;
    });
  }
  async findCreateReplay(input: TodoCreateRequest): Promise<CreateReplay | null> {
    const { key, digest } = createReceipt(input);
    const receipt = await this.store.read(key);
    if (!receipt) return null;
    requireInvariant(receipt.pk === key.pk && receipt.sk === key.sk);
    if (receipt.todoId === undefined && receipt.digest === undefined)
      return { kind: 'idempotency-conflict' };
    requireInvariant(isTodoIdentifier(receipt.todoId));
    if (receipt.digest !== digest) return { kind: 'idempotency-conflict' };
    const todo = await this.get(input.householdId, receipt.todoId);
    // Bind retries to the original digest. Edits may have changed all three input fields.
    if (!todo) return { kind: 'idempotency-conflict' };
    requireInvariant(todo.createdBy === input.callerSub);
    return { kind: 'replayed', todo };
  }

  async create(input: TodoCreateRequest): Promise<CreateResult> {
    const { householdId, assigneeMemberId, dueDate } = input;
    requireInvariant(
      isTodoIdentifier(assigneeMemberId) &&
        isValidTodoTitle(input.title) &&
        (dueDate === undefined || isValidDueDate(dueDate)) &&
        (input.labelId === undefined || isTodoIdentifier(input.labelId)),
    );
    const { receiptId, key, digest } = createReceipt(input);
    const todo: ActiveTodoRecord = {
      householdId,
      assigneeMemberId,
      todoId: this.id(),
      title: input.title.trim(),
      ...(dueDate === undefined ? {} : { dueDate }),
      ...(input.labelId === undefined ? {} : { labelId: input.labelId }),
      status: TodoStatus.active,
      version: 1,
      createdBy: input.callerSub,
      createdAt: this.now().toISOString(),
    };
    const { todoId } = todo;
    const absent = { pk: undefined };
    const writes: ConditionalRecordWrite[] = [
      ...activeMemberGuards(householdId, assigneeMemberId, input),
      { key: todoKey(householdId, todoId), expected: absent, put: { ...todo } },
      { key: activeKey(todo), expected: absent, put: { ...todo } },
      { key: assignmentKey(todo), expected: absent, put: { todoId, receiptId } },
      { key, expected: absent, put: { todoId, digest } },
    ];
    if (todo.labelId !== undefined) {
      writes.push(
        {
          key: labelKey(householdId, todo.labelId),
          expected: { labelId: todo.labelId },
        },
        { key: activeLabelKey(todo), expected: absent, put: { ...todo } },
      );
    }
    const created = await writeTodo(this.store, writes);
    if (created) return { kind: 'created', todo };
    return (await this.findCreateReplay(input)) ?? { kind: 'conflict' };
  }

  async complete(input: Actor & { todo: ActiveTodoRecord }): Promise<CompletedTodoRecord | null> {
    const { todo } = input;
    const { householdId, todoId, assigneeMemberId, version } = todo;
    const transition = {
      status: TodoStatus.complete,
      version: version + 1,
      completedBy: input.callerSub,
      completedAt: this.now().toISOString(),
    };
    const completed = await writeTodo(this.store, [
      ...activeMemberGuards(householdId, assigneeMemberId, input),
      {
        key: todoKey(householdId, todoId),
        expected: { status: TodoStatus.active, version, assigneeMemberId },
        set: transition,
      },
      ...projections(todo, { ...todo, ...transition }),
    ]);
    if (!completed) return null;
    return { ...todo, ...transition };
  }
  private async replace<T extends TodoRecord>(
    actor: Actor,
    before: TodoRecord,
    after: T,
    extraGuards: ConditionalRecordWrite[] = [],
  ): Promise<T | null> {
    const { householdId, todoId, assigneeMemberId } = before;
    const writes = [...activeMemberGuards(householdId, assigneeMemberId, actor), ...extraGuards];
    if (after.assigneeMemberId !== assigneeMemberId) {
      const assignment = await this.store.read(assignmentKey(before));
      if (!assignment || assignment.todoId !== todoId || typeof assignment.receiptId !== 'string')
        return null;
      const receiptId = assignment.receiptId;
      if (after.assigneeMemberId !== actor.callerMemberId) {
        writes.push({
          key: householdMemberKey(householdId, after.assigneeMemberId),
          expected: {
            activationState: MembershipActivationState.active,
            memberId: after.assigneeMemberId,
          },
        });
      }
      writes.push(
        { key: assignmentKey(before), expected: { todoId, receiptId }, delete: true },
        {
          key: assignmentKey(after),
          expected: { pk: undefined },
          put: { todoId, receiptId, moved: MOVED_ASSIGNMENT },
        },
      );
    }
    writes.push(
      { key: todoKey(householdId, todoId), expected: versionGuard(before), put: { ...after } },
      ...projections(before, after),
    );
    if (!(await writeTodo(this.store, writes))) return null;
    return after;
  }
  async edit(
    actor: Actor & { todo: ActiveTodoRecord; input: EditTodoInput },
  ): Promise<ActiveTodoRecord | null> {
    const {
      todo,
      input: { title, dueDate, assigneeMemberId, labelId },
    } = actor;
    requireInvariant(
      todo.status === TodoStatus.active &&
        isValidTodoTitle(title) &&
        isTodoIdentifier(assigneeMemberId) &&
        (dueDate === undefined || isValidDueDate(dueDate)) &&
        (labelId === undefined || labelId === null || isTodoIdentifier(labelId)),
    );
    const next = nextFields(todo);
    if (dueDate === undefined) delete next.dueDate;
    else next.dueDate = dueDate;
    if (labelId === null) delete next.labelId;
    else if (labelId !== undefined) next.labelId = labelId;
    const guards: ConditionalRecordWrite[] =
      labelId === undefined || labelId === null
        ? []
        : [
            {
              key: labelKey(todo.householdId, labelId),
              expected: { labelId },
            },
          ];
    return this.replace(
      actor,
      todo,
      {
        ...next,
        status: TodoStatus.active,
        title: title.trim(),
        assigneeMemberId,
      },
      guards,
    );
  }

  async setLabel(
    actor: Actor & { todo: TodoRecord; labelId: string | null },
  ): Promise<ActiveTodoRecord | CompletedTodoRecord | null> {
    const { todo, labelId } = actor;
    requireInvariant(
      todo.status !== TodoStatus.archived && (labelId === null || isTodoIdentifier(labelId)),
    );
    const next = nextFields(todo);
    if (labelId === null) delete next.labelId;
    else next.labelId = labelId;
    const guards: ConditionalRecordWrite[] =
      labelId === null
        ? []
        : [
            {
              key: labelKey(todo.householdId, labelId),
              expected: { labelId },
            },
          ];
    if (todo.status === TodoStatus.active)
      return this.replace(actor, todo, { ...next, status: TodoStatus.active }, guards);
    return this.replace(
      actor,
      todo,
      {
        ...next,
        status: TodoStatus.complete,
        completedAt: todo.completedAt,
        completedBy: todo.completedBy,
      },
      guards,
    );
  }
  async archive(actor: Actor & { todo: TodoRecord }): Promise<ArchivedTodoRecord | null> {
    const { todo } = actor;
    requireInvariant(todo.status !== TodoStatus.archived);
    return this.replace(actor, todo, {
      ...todo,
      version: todo.version + 1,
      status: TodoStatus.archived,
      preArchiveStatus: todo.status,
      archivedAt: this.now().toISOString(),
      archivedBy: actor.callerSub,
    });
  }
  async restore(
    actor: Actor & { todo: TodoRecord },
  ): Promise<ActiveTodoRecord | CompletedTodoRecord | null> {
    const { todo } = actor;
    requireInvariant(todo.status === TodoStatus.archived);
    if (todo.preArchiveStatus === TodoStatus.complete) {
      requireInvariant(todo.completedAt && todo.completedBy);
      return this.replace(actor, todo, {
        ...nextFields(todo),
        status: TodoStatus.complete,
        completedAt: todo.completedAt,
        completedBy: todo.completedBy,
      });
    }
    return this.replace(actor, todo, { ...nextFields(todo), status: TodoStatus.active });
  }
  async reopen(actor: Actor & { todo: TodoRecord }): Promise<ActiveTodoRecord | null> {
    const { todo } = actor;
    requireInvariant(todo.status === TodoStatus.complete);
    return this.replace(actor, todo, { ...nextFields(todo), status: TodoStatus.active });
  }
  async delete(actor: Actor & { todo: TodoRecord }): Promise<boolean> {
    const { todo } = actor;
    const { householdId, todoId, assigneeMemberId } = todo;
    const deletedAt = this.now().toISOString();
    return writeTodo(this.store, [
      ...activeMemberGuards(householdId, assigneeMemberId, actor),
      { key: todoKey(householdId, todoId), expected: versionGuard(todo), delete: true },
      ...projections(todo),
      {
        key: auditKey(householdId, todoId),
        expected: { pk: undefined },
        put: { ...todo, deletedBy: actor.callerSub, deletedAt },
      },
      { key: assignmentKey(todo), expected: { todoId, deletedAt: undefined }, set: { deletedAt } },
    ]);
  }
}

function removalGuard({
  householdId,
  target: { memberId, sub },
  owner,
}: ChildRemovalContext): ConditionalRecordWrite {
  return {
    key: membershipLookupKey(sub),
    expected: {
      householdId,
      memberId,
      activationState: MembershipActivationState.inactive,
      removalOwner: owner,
    },
  };
}
// After reassignment, the original assignee may still be active. A key-only Put spends
// the original request without retaining any Todo, payload digest or child fields.
function purgeReceipt(
  householdId: string,
  receiptId: string,
  todoId: string,
  moved: number | undefined,
): ConditionalRecordWrite {
  const key = receiptKey(householdId, receiptId);
  if (moved === MOVED_ASSIGNMENT) return { key, expected: { todoId }, put: {} };
  return { key, expected: { todoId }, delete: true };
}
function removalWrites(
  context: ChildRemovalContext,
  todo: TodoRecord,
  receiptId: string,
  moved: number | undefined,
): ConditionalRecordWrite[] {
  const { householdId, target } = context;
  const { memberId } = target;
  const { todoId, status, version } = todo;
  const writes: ConditionalRecordWrite[] = [
    removalGuard(context),
    {
      key: todoKey(householdId, todoId),
      expected: { assigneeMemberId: memberId, version, status },
      delete: true,
    },
    { key: assignmentKey(todo), expected: { todoId, receiptId, moved }, delete: true },
    purgeReceipt(householdId, receiptId, todoId, moved),
  ];
  writes.push(...projections(todo));
  return writes;
}

/** Removal freezes assignments first. Each atomic deletion also drops its own purge index entry. */
export async function removeAssignedTodos(
  store: ConditionalRecordStore,
  context: ChildRemovalContext,
): Promise<void> {
  const { householdId, target } = context;
  const { memberId } = target;
  requireInvariant(store.query);
  const pk = householdKey(householdId).pk;
  const assignments = await store.query(pk, assignmentPrefix(memberId));
  const todos = new TodoRepository(store);
  for (const row of assignments) {
    const { todoId, receiptId, moved } = row;
    requireInvariant(moved === undefined || moved === MOVED_ASSIGNMENT);
    requireInvariant(row.pk === pk && isTodoIdentifier(todoId) && typeof receiptId === 'string');
    if (row.deletedAt !== undefined) {
      requireInvariant(
        validInstant(row.deletedAt) && row.sk === assignmentPrefix(memberId) + todoId,
      );
      if (
        !(await writeTodo(store, [
          removalGuard(context),
          {
            key: auditKey(householdId, todoId),
            expected: { todoId, assigneeMemberId: memberId, deletedAt: row.deletedAt },
            delete: true,
          },
          {
            key: recordKey(householdId, row.sk),
            expected: { todoId, receiptId, moved, deletedAt: row.deletedAt },
            delete: true,
          },
          purgeReceipt(householdId, receiptId, todoId, moved),
        ]))
      )
        throw new PendingParentFailure('conflict');
      continue;
    }
    const todo = await todos.get(householdId, todoId);
    requireInvariant(
      todo && todo.assigneeMemberId === memberId && row.sk === assignmentKey(todo).sk,
    );
    const writes = removalWrites(context, todo, receiptId, moved);
    // Older completions have no projections. A concurrent migration cannot add them once
    // the child is inactive. Prove absence in the same transaction as the canonical delete.
    if (todo.status === TodoStatus.complete) {
      for (const key of projectionKeys(todo)) {
        if (await store.read(key)) continue;
        const index = writes.findIndex((write) => write.key.sk === key.sk);
        requireInvariant(index >= 0);
        writes[index] = { key, expected: { pk: undefined } };
      }
    }
    if (await writeTodo(store, writes)) continue;

    // A winning completion has already deleted the active projection. Rebuild once
    // only for that transition, with the original owner, assignment and receipt guards.
    if (todo.status !== TodoStatus.active) throw new PendingParentFailure('conflict');
    const current = await todos.get(householdId, todoId);
    if (
      current?.status !== TodoStatus.complete ||
      current.version !== todo.version + 1 ||
      current.assigneeMemberId !== memberId ||
      current.createdAt !== todo.createdAt ||
      current.createdBy !== todo.createdBy ||
      current.title !== todo.title ||
      current.dueDate !== todo.dueDate ||
      current.labelId !== todo.labelId
    )
      throw new PendingParentFailure('conflict');
    if (!(await writeTodo(store, removalWrites(context, current, receiptId, moved))))
      throw new PendingParentFailure('conflict');
  }
}
/** Operator migration only. Rerun for this household if a conditional write loses a race. */
export async function backfillCompletionHistory(
  store: ConditionalRecordStore,
  householdId: string,
): Promise<void> {
  requireInvariant(store.query);
  const pk = householdKey(householdId).pk;
  const rows = await store.query(pk, TODO_PREFIX);
  for (const row of rows) {
    const todo = readTodo(householdId, row);
    if (todo.status !== TodoStatus.complete) continue;
    const key = todoKey(householdId, todo.todoId);
    requireInvariant(row.sk === key.sk);
    const writes: ConditionalRecordWrite[] = [
      { key, expected: versionGuard(todo) },
      {
        key: householdMemberKey(householdId, todo.assigneeMemberId),
        expected: {
          memberId: todo.assigneeMemberId,
          activationState: MembershipActivationState.active,
        },
      },
    ];
    for (const projection of projectionKeys(todo)) {
      const current = await store.read(projection);
      if (current) {
        requireInvariant(
          current.todoId === todo.todoId &&
            current.version === todo.version &&
            current.status === todo.status,
        );
        continue;
      }
      writes.push({
        key: projection,
        expected: { pk: undefined },
        put: { ...todo },
      });
    }
    if (writes.length > 2 && !(await writeTodo(store, writes)))
      throw new PendingParentFailure('conflict');
  }
}
