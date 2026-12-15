import { messages } from '../i18n/messages';
import { serializeCapabilities } from '../../shared/authorizationCapabilities';
import {
  TodoApi,
  TodoStatus,
  isTodoIdentifier,
  isValidDueDate,
  isValidTodoLabelName,
  isValidTodoTitle,
  type ActiveTodo,
  type HistoricalTodo,
  type TodoIdentity,
  type TodoLabel,
  type TodoLabelAssignmentInput,
  type TodoLabelList,
  type TodoLabelOption,
  type TodoMutation,
  type CompletedTodo,
  type CreateTodoInput,
  type EditTodoInput,
  type TodoAssignees,
  type TodoList,
  type TodoMember,
  type TodoPage,
  type TodoHistoryPage,
} from '../../shared/todoContract';
import {
  APPLICATION_JSON,
  fetchAuthenticatedJson,
  HttpHeader,
  HttpMethod,
  type CredentialSource,
} from './apiClient';

type Failure = {
  kind: 'error';
  message: string;
  recoverable: boolean;
  denied: boolean;
  conflict: boolean;
  current?: ActiveTodo | HistoricalTodo;
  fieldErrors?: Array<{ field: string; code: string; message: string }>;
};
export type TodoResult<T> = { kind: 'success'; data: T } | Failure;
type ApiFailure = {
  current?: ActiveTodo | HistoricalTodo;
  error?: { fieldErrors?: Failure['fieldErrors'] };
};

function failure(status?: number, body?: ApiFailure | null): Failure {
  const denied = status === 401 || status === 403 || status === 404;
  return {
    kind: 'error',
    message: denied ? messages.todoApi.unavailable : messages.todoApi.failure,
    recoverable: !denied,
    denied,
    conflict: status === 409,
    ...(status === 409 && body?.current && validRow(body.current) ? { current: body.current } : {}),
    fieldErrors: body?.error?.fieldErrors,
  };
}

function normalizeMembers(members: TodoMember[]): TodoMember[] {
  return members.map((member) => ({
    ...member,
    allowedActions: serializeCapabilities(member.allowedActions ?? []),
  }));
}
function validLabel(label: TodoLabel) {
  return isTodoIdentifier(label?.labelId) && isValidTodoLabelName(label?.displayName);
}
function normalizeLabels<T extends TodoLabel>(labels: T[]): T[] | null {
  if (!Array.isArray(labels)) return null;
  const seen = new Set<string>();
  const result: T[] = [];
  for (const label of labels) {
    if (!validLabel(label) || seen.has(label.labelId)) return null;
    seen.add(label.labelId);
    result.push({
      ...label,
      displayName: label.displayName.trim(),
    });
  }
  return result;
}
function normalizeLabelOptions(labels: TodoLabelOption[]): TodoLabelOption[] | null {
  if (!Array.isArray(labels)) return null;
  if (labels.some((label) => typeof label.usedByCaller !== 'boolean')) return null;
  return normalizeLabels(labels);
}

export async function listTodoAssignees(
  session: CredentialSource,
  send: typeof fetch = fetch,
): Promise<TodoResult<TodoAssignees>> {
  try {
    const { response, body } = await fetchAuthenticatedJson<TodoAssignees & ApiFailure>(
      TodoApi.list,
      session,
      { method: HttpMethod.get, headers: { [TodoApi.viewHeader]: TodoApi.assigneesView } },
      send,
    );
    if (!response.ok || !Array.isArray(body?.members)) return failure(response.status, body);
    return { kind: 'success', data: { members: normalizeMembers(body.members) } };
  } catch {
    return failure();
  }
}

function validIdentity(value?: TodoIdentity) {
  return (
    isTodoIdentifier(value?.memberId) &&
    typeof value?.displayName === 'string' &&
    !!value.displayName.trim()
  );
}
function validEvent(actor?: TodoIdentity, at?: string) {
  return validIdentity(actor) && typeof at === 'string' && Number.isFinite(Date.parse(at));
}
function validRow(todo: ActiveTodo | HistoricalTodo) {
  if (
    !isTodoIdentifier(todo.todoId) ||
    !isTodoIdentifier(todo.assigneeMemberId) ||
    !isValidTodoTitle(todo.title) ||
    (todo.dueDate !== undefined && !isValidDueDate(todo.dueDate)) ||
    (todo.labelId !== undefined && !isTodoIdentifier(todo.labelId)) ||
    !Number.isSafeInteger(todo.version) ||
    todo.version < 1
  )
    return false;
  if (todo.status === TodoStatus.active) return true;
  if (!validIdentity(todo.assignee) || todo.assignee.memberId !== todo.assigneeMemberId)
    return false;
  if (todo.status === TodoStatus.archived) {
    if (!validEvent(todo.archivedBy, todo.archivedAt)) return false;
    if (todo.preArchiveStatus === TodoStatus.active) return !todo.completedAt && !todo.completedBy;
    if (todo.preArchiveStatus !== TodoStatus.complete) return false;
  } else if (todo.status !== TodoStatus.complete) return false;
  return validEvent(todo.completedBy, todo.completedAt);
}

function filteredUrl(url: string, labelId?: string): string | null {
  if (labelId === undefined) return url;
  if (!isTodoIdentifier(labelId)) return null;
  return `${url}?${TodoApi.labelQuery}=${encodeURIComponent(labelId)}`;
}

async function readPages<T extends ActiveTodo | HistoricalTodo>(
  session: CredentialSource,
  send: typeof fetch,
  url: string,
  accepts: (row: ActiveTodo | HistoricalTodo) => row is T,
  labelId?: string,
  includeMembers = false,
): Promise<TodoResult<{ todos: T[]; members: TodoMember[]; labels: TodoLabelOption[] }>> {
  const target = filteredUrl(url, labelId);
  if (!target) return failure();
  const rows = new Map<string, T>();
  const seen = new Set<string>();
  let members: TodoMember[] | undefined;
  let labels: TodoLabelOption[] | undefined;
  let cursor: string | undefined;
  try {
    do {
      const { response, body } = await fetchAuthenticatedJson<
        (TodoPage | TodoHistoryPage) & ApiFailure
      >(
        target,
        session,
        { method: HttpMethod.get, headers: cursor ? { [TodoApi.cursorHeader]: cursor } : {} },
        send,
      );
      if (!response.ok || !Array.isArray(body?.todos)) return failure(response.status, body);
      if (includeMembers && members === undefined) {
        if (!('members' in body) || !Array.isArray(body.members)) return failure();
        members = normalizeMembers(body.members);
      }
      if (labels === undefined) {
        if (!('labels' in body) || !Array.isArray(body.labels)) return failure();
        const normalized = normalizeLabelOptions(body.labels);
        if (!normalized) return failure();
        labels = normalized;
      }
      for (const todo of body.todos) {
        if (!accepts(todo) || !validRow(todo)) return failure();
        // A restore or reassignment can move a row beyond an earlier page boundary.
        const earlier = rows.get(todo.todoId);
        if (earlier && earlier.version >= todo.version) continue;
        rows.delete(todo.todoId);
        rows.set(todo.todoId, {
          ...todo,
          allowedActions: serializeCapabilities(todo.allowedActions ?? []),
        });
      }
      cursor = body.nextCursor;
      if (cursor === undefined)
        return {
          kind: 'success',
          data: { todos: [...rows.values()], members: members ?? [], labels: labels ?? [] },
        };
      if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) return failure();
      seen.add(cursor);
    } while (cursor);
  } catch {
    return failure();
  }
  return failure();
}
export function listTodos(
  session: CredentialSource,
  send: typeof fetch = fetch,
  labelId?: string,
): Promise<TodoResult<TodoList>> {
  return readPages(
    session,
    send,
    TodoApi.list,
    (row): row is ActiveTodo => row.status === TodoStatus.active,
    labelId,
    true,
  );
}
export async function listTodoHistory(
  session: CredentialSource,
  send: typeof fetch = fetch,
  labelId?: string,
): Promise<TodoResult<{ todos: HistoricalTodo[]; labels: TodoLabelOption[] }>> {
  const result = await readPages(
    session,
    send,
    TodoApi.history,
    (row): row is HistoricalTodo =>
      row.status === TodoStatus.complete || row.status === TodoStatus.archived,
    labelId,
  );
  if (result.kind === 'error') return result;
  return {
    kind: 'success',
    data: { todos: result.data.todos, labels: result.data.labels },
  };
}
export async function listTodoLabels(
  session: CredentialSource,
  send: typeof fetch = fetch,
  prefix?: string,
): Promise<TodoResult<TodoLabelList>> {
  try {
    const url =
      prefix === undefined
        ? TodoApi.labels
        : `${TodoApi.labels}?${TodoApi.prefixQuery}=${encodeURIComponent(prefix)}`;
    const { response, body } = await fetchAuthenticatedJson<TodoLabelList & ApiFailure>(
      url,
      session,
      { method: HttpMethod.get },
      send,
    );
    if (!response.ok || !Array.isArray(body?.labels)) return failure(response.status, body);
    const labels = normalizeLabels(body.labels);
    if (!labels) return failure();
    return { kind: 'success', data: { labels } };
  } catch {
    return failure();
  }
}
export async function createTodoLabel(
  session: CredentialSource,
  name: string,
  send: typeof fetch = fetch,
): Promise<TodoResult<TodoLabel>> {
  try {
    const { response, body } = await fetchAuthenticatedJson<ApiFailure & { label?: TodoLabel }>(
      TodoApi.labels,
      session,
      {
        method: HttpMethod.post,
        headers: { [HttpHeader.contentType]: APPLICATION_JSON },
        body: JSON.stringify({ name }),
      },
      send,
    );
    if (!response.ok || !body?.label || !validLabel(body.label))
      return failure(response.status, body);
    return {
      kind: 'success',
      data: { labelId: body.label.labelId, displayName: body.label.displayName.trim() },
    };
  } catch {
    return failure();
  }
}
export async function mutateTodo(
  session: CredentialSource,
  todo: ActiveTodo | HistoricalTodo,
  action: TodoMutation,
  input?: CreateTodoInput | EditTodoInput | TodoLabelAssignmentInput,
  send: typeof fetch = fetch,
): Promise<TodoResult<void>> {
  const { todoId, version } = todo;
  let method: string = HttpMethod.post;
  let payload: object = { version };
  if (action === 'delete') {
    method = HttpMethod.delete;
    payload = { version, confirmation: true };
  } else if (action === 'edit') {
    if (!input || !('title' in input)) return failure();
    method = HttpMethod.put;
    const edit = input as EditTodoInput;
    payload = {
      version,
      title: edit.title.trim(),
      assigneeMemberId: edit.assigneeMemberId,
      ...(edit.dueDate === undefined ? {} : { dueDate: edit.dueDate }),
      ...(edit.labelId === undefined ? {} : { labelId: edit.labelId }),
    };
  } else if (action === 'label') {
    if (!input || !('labelId' in input)) return failure();
    if (input.labelId !== null && !isTodoIdentifier(input.labelId)) return failure();
    method = HttpMethod.put;
    payload = { version, labelId: input.labelId };
  }
  try {
    const { response, body } = await fetchAuthenticatedJson<
      ApiFailure & { todo?: ActiveTodo | HistoricalTodo }
    >(
      TodoApi[action](todoId),
      session,
      {
        method,
        headers: { [HttpHeader.contentType]: APPLICATION_JSON },
        body: JSON.stringify(payload),
      },
      send,
    );
    if (!response.ok) return failure(response.status, body);
    if (action === 'delete') {
      if (response.status !== 204) return failure();
    } else if (
      body?.todo?.todoId !== todoId ||
      body.todo.version !== version + 1 ||
      !validRow(body.todo)
    )
      return failure();
    return { kind: 'success', data: undefined };
  } catch {
    return failure();
  }
}

export async function createTodo(
  session: CredentialSource,
  input: CreateTodoInput,
  idempotencyKey: string,
  send: typeof fetch = fetch,
): Promise<TodoResult<{ todoId: string }>> {
  try {
    const { title, assigneeMemberId, dueDate, labelId } = input;
    const { response, body } = await fetchAuthenticatedJson<
      ApiFailure & { todo?: ActiveTodo | CompletedTodo }
    >(
      TodoApi.create,
      session,
      {
        method: HttpMethod.post,
        headers: {
          [HttpHeader.contentType]: APPLICATION_JSON,
          [HttpHeader.idempotencyKey]: idempotencyKey,
        },
        body: JSON.stringify({
          title: title.trim(),
          assigneeMemberId,
          ...(dueDate === undefined ? {} : { dueDate }),
          ...(labelId === undefined ? {} : { labelId }),
        }),
      },
      send,
    );
    if (!response.ok || !isTodoIdentifier(body?.todo?.todoId))
      return failure(response.status, body);
    return { kind: 'success', data: { todoId: body.todo.todoId } };
  } catch {
    return failure();
  }
}

export async function completeTodo(
  session: CredentialSource,
  todoId: string,
  version: number,
  send: typeof fetch = fetch,
): Promise<TodoResult<{ todoId: string; alreadyCompleted: boolean }>> {
  try {
    const { response, body } = await fetchAuthenticatedJson<
      ApiFailure & { todo?: CompletedTodo; alreadyCompleted?: boolean }
    >(
      TodoApi.complete(todoId),
      session,
      {
        method: HttpMethod.post,
        headers: { [HttpHeader.contentType]: APPLICATION_JSON },
        body: JSON.stringify({ version }),
      },
      send,
    );
    if (
      !response.ok ||
      body?.todo?.todoId !== todoId ||
      body.todo.status !== TodoStatus.complete ||
      typeof body.alreadyCompleted !== 'boolean'
    )
      return failure(response.status, body);
    return { kind: 'success', data: { todoId, alreadyCompleted: body.alreadyCompleted } };
  } catch {
    return failure();
  }
}
