import { messages } from '../../i18n/messages';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory } from 'vue-router';
import App from '../../App.vue';
import { createAppRouter } from '../../router';
import { applyMembershipContext } from '../../presentation/appContext';
import { completionEffect } from '../../presentation/todoEffects';
import { createSessionController } from '../../session/sessionController';
import { sessionControllerKey } from '../../session/injection';
import {
  completeTodo,
  createTodo,
  listTodoAssignees,
  listTodos,
  listTodoHistory,
  listTodoLabels,
  mutateTodo,
} from '../../services/todoClient';
import { Capability } from '../../../shared/authorizationCapabilities';
import { TodoStatus, type TodoList } from '../../../shared/todoContract';
import { parentCapabilities, childCapabilities } from '../../../tests/helpers/capabilityFixtures';

vi.mock('../../services/todoClient', () => ({
  listTodoAssignees: vi.fn(),
  listTodos: vi.fn(),
  listTodoHistory: vi.fn(),
  listTodoLabels: vi.fn(),
  createTodoLabel: vi.fn(),
  mutateTodo: vi.fn(),
  createTodo: vi.fn(),
  completeTodo: vi.fn(),
}));

const profile = { memberId: 'child', displayName: 'Jamie', color: 'DUSK' as const, version: 2 };
const todo = {
  title: 'Read a book',
  assigneeMemberId: profile.memberId,
  todoId: 'first',
  version: 3,
  status: TodoStatus.active,
  allowedActions: [Capability.todoComplete],
};
const failure = {
  kind: 'error' as const,
  message: 'Please try again.',
  recoverable: true,
  denied: false,
  conflict: false,
};
function data(): TodoList {
  return {
    members: [{ ...profile, allowedActions: [Capability.todoAssign] }],
    todos: [todo, { ...todo, todoId: 'second', title: 'Water plants' }],
    labels: [],
  };
}
const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach((f) => f());
  applyMembershipContext(null);
  vi.useRealTimers();
  vi.resetAllMocks();
});

async function fixture(path = '/todos', parent = false, list = data()) {
  const membership = {
    memberId: parent ? 'parent' : 'child',
    username: 'member',
    role: parent ? ('parent' as const) : ('child' as const),
    capabilities: parent ? parentCapabilities : childCapabilities,
    household: { householdId: 'one', name: 'River', timezone: 'America/Chicago' },
  };
  const session = createSessionController({
    provider: {
      restore: async () => ({
        kind: 'usable',
        credentials: {
          idToken: 'synthetic',
          accessToken: 'synthetic',
          expiresAt: new Date(Date.now() + 3600000),
        },
      }),
      signOut: vi.fn(),
      signIn: vi.fn(),
    },
    readContext: async () => ({
      kind: 'success',
      context: {
        kind: 'active',
        membership,
        profile: { ...profile, memberId: membership.memberId },
      },
    }),
  });
  const router = createAppRouter(session, createMemoryHistory());
  await router.push(path);
  applyMembershipContext(membership);
  vi.mocked(listTodos).mockResolvedValue({ kind: 'success', data: list });
  vi.mocked(listTodoAssignees).mockResolvedValue({
    kind: 'success',
    data: { members: list.members },
  });
  vi.mocked(listTodoLabels).mockResolvedValue({ kind: 'success', data: { labels: [] } });
  const wrapper = mount(App, {
    attachTo: document.body,
    global: { plugins: [router], provide: { [sessionControllerKey as symbol]: session } },
  });
  cleanups.push(() => {
    wrapper.unmount();
    session.dispose();
  });
  await flushPromises();
  return { wrapper, router, session };
}

describe('Todo assignment', () => {
  it.each([false, true])(
    'restores heading focus after assignee retry unless the user moved focus (moved=%s)',
    async (moved) => {
      let resolve!: (result: Awaited<ReturnType<typeof listTodoAssignees>>) => void;
      vi.mocked(listTodoAssignees)
        .mockResolvedValueOnce(failure)
        .mockImplementationOnce(
          () =>
            new Promise((finish) => {
              resolve = finish;
            }),
        );
      const { wrapper } = await fixture('/todos/new', true);
      const retry = wrapper.get<HTMLButtonElement>('[role=alert] button');
      retry.element.focus();
      expect(document.activeElement).toBe(retry.element);
      retry.element.click();
      await flushPromises();
      expect(wrapper.find('[role=alert] button').exists()).toBe(false);
      const link = wrapper.get<HTMLAnchorElement>('nav a[href="/todos"]');
      if (moved) link.element.focus();
      resolve({ kind: 'success', data: data() });
      await flushPromises();
      expect(wrapper.find('form').exists()).toBe(true);
      expect(listTodoAssignees).toHaveBeenCalledTimes(2);
      expect(listTodos).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(moved ? link.element : wrapper.get('h2').element);
    },
  );

  it('preserves all fields and the request key on a creation conflict until explicit retry', async () => {
    const { wrapper, router } = await fixture('/todos/new', true);
    vi.mocked(createTodo)
      .mockResolvedValueOnce({ ...failure, conflict: true })
      .mockResolvedValueOnce({ kind: 'success', data: { todoId: 'created' } });
    await wrapper.get('#todo-title').setValue(' Bring in groceries ');
    await wrapper.get('input[type=radio]').setValue(true);
    await wrapper.get('#todo-date').setValue('2028-02-29');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(createTodo).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(wrapper.get('form [role=alert]').element);
    expect((wrapper.get('#todo-title').element as HTMLInputElement).value).toBe(
      ' Bring in groceries ',
    );
    expect((wrapper.get('input[type=radio]').element as HTMLInputElement).checked).toBe(true);
    expect((wrapper.get('#todo-date').element as HTMLInputElement).value).toBe('2028-02-29');
    const retry = wrapper.get('form button[type=submit]');
    expect(retry.text()).toBe('Retry');
    await retry.trigger('click');
    await flushPromises();
    expect(createTodo).toHaveBeenCalledTimes(2);
    const [first, second] = vi.mocked(createTodo).mock.calls;
    expect(first[2]).toBeTruthy();
    expect(second.slice(1)).toEqual(first.slice(1));
    expect(router.currentRoute.value.path).toBe('/todos');
  });

  it('validates the trimmed Unicode title and scalar member and preserves the draft for retry', async () => {
    const { wrapper } = await fixture('/todos/new', true);
    const form = wrapper.get('form');
    const title = form.get('#todo-title');
    await title.setValue('🌳'.repeat(201));
    await form.trigger('submit');
    await flushPromises();
    expect(createTodo).not.toHaveBeenCalled();
    expect(form.text()).toContain(messages.todoApi.title);
    expect(form.text()).toContain(messages.todoApi.assignee);
    expect(document.activeElement).toBe(form.get('[role="alert"]').element);
    const accepted = '🌳'.repeat(200);
    await title.setValue('  ' + accepted + '  ');
    await form.get('input[type=radio]').setValue(true);
    await form.get('input[type=date]').setValue('2028-02-29');
    vi.mocked(createTodo).mockResolvedValue(failure);
    await form.trigger('submit');
    await flushPromises();
    expect(form.get('button[type=submit]').text()).toBe('Retry');
    const request = vi.mocked(createTodo).mock.calls[0];
    expect(request?.[1]).toEqual({
      title: accepted,
      assigneeMemberId: 'child',
      dueDate: '2028-02-29',
    });
    expect(request?.[0]).toMatchObject({
      credentials: expect.any(Function),
      isCurrent: expect.any(Function),
    });
    expect((title.element as HTMLInputElement).value.trim()).toBe(accepted);
    await form.trigger('submit');
    await flushPromises();
    expect(vi.mocked(createTodo).mock.calls[1]?.[2]).toBe(request?.[2]);
    await title.setValue('Changed');
    expect(form.get('button[type=submit]').text()).toBe('Create Todo');
    await form.trigger('submit');
    await flushPromises();
    expect(vi.mocked(createTodo).mock.calls[2]?.[2]).not.toBe(request?.[2]);
  });
  it('offers only eligible members and clears drafts on cancellation', async () => {
    const list = data();
    list.members.push({
      memberId: 'hidden',
      displayName: 'Unavailable member',
      allowedActions: [],
    });
    const { wrapper, router } = await fixture('/todos', true, list);
    await router.push('/todos/new');
    await flushPromises();
    expect(wrapper.get('form').text()).not.toContain('Unavailable member');
    await wrapper.get('#todo-title').setValue('Draft');
    await wrapper.get('form a').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/todos');
    expect(createTodo).not.toHaveBeenCalled();
    await router.push('/todos/new');
    await flushPromises();
    expect((wrapper.get('#todo-title').element as HTMLInputElement).value).toBe('');
  });
});

describe('Todo lists', () => {
  it('keeps the list on completion conflict and lets an explicit refresh reconcile the row', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { wrapper } = await fixture();
    vi.mocked(completeTodo).mockResolvedValue({ ...failure, conflict: true });
    const button = wrapper.get('button[aria-label^="Complete Read"]');
    await button.trigger('click');
    await flushPromises();
    expect(wrapper.get('li [role=alert]').text()).toMatch(/changed.*refresh/i);
    expect(wrapper.find('[data-effect]').exists()).toBe(false);
    expect(document.activeElement).toBe(button.element);
    expect(button.attributes('disabled')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2000);
    expect(wrapper.findAll('li')).toHaveLength(2);
    expect(completeTodo).toHaveBeenCalledOnce();
    expect(listTodos).toHaveBeenCalledOnce();
    const current = data();
    current.todos.shift();
    vi.mocked(listTodos).mockResolvedValueOnce({ kind: 'success', data: current });
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(wrapper.find('li [role=alert]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('Read a book');
    expect(wrapper.text()).toContain('Water plants');
    expect(completeTodo).toHaveBeenCalledOnce();
  });

  it('disambiguates duplicate display names on headings, completion buttons, and assignment controls', async () => {
    const list = data();
    list.members = [
      { ...profile, username: 'jamie-one', allowedActions: [Capability.todoAssign] },
      {
        ...profile,
        username: 'jamie-two',
        memberId: 'second-child',
        allowedActions: [Capability.todoAssign],
      },
    ];
    const { wrapper, router } = await fixture('/todos', true, list);
    expect(wrapper.get('h3').text()).toContain('@jamie-one');
    expect(wrapper.get('button[aria-label^="Complete Read"]').attributes('aria-label')).toContain(
      '@jamie-one',
    );
    await router.push('/todos/new');
    await flushPromises();
    expect(wrapper.findAll('fieldset label').map((label) => label.text())).toEqual([
      expect.stringContaining('@jamie-one'),
      expect.stringContaining('@jamie-two'),
    ]);
  });

  it('chooses stable effects and allows immediate completion of the next Todo', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { wrapper } = await fixture();
    vi.mocked(completeTodo).mockImplementation(async (_request, todoId) => ({
      kind: 'success',
      data: { todoId, alreadyCompleted: false },
    }));
    const [first, second] = wrapper.findAll('button[aria-label^="Complete "]');
    await first.trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-effect]').attributes('data-effect')).toBe(completionEffect('first'));
    expect(document.activeElement).toBe(second.element);
    await second.trigger('click');
    await flushPromises();
    expect(completeTodo).toHaveBeenCalledTimes(2);
    expect(wrapper.findAll('[data-effect]')).toHaveLength(2);
    expect(document.activeElement).toBe(wrapper.get('h2').element);
    await vi.advanceTimersByTimeAsync(2000);
    expect(wrapper.find('li').exists()).toBe(false);
    expect(wrapper.text()).toContain('All caught up!');
    expect(wrapper.find('[data-effect]').exists()).toBe(false);
    expect(new Set(['a', 'b'].map(completionEffect))).toEqual(new Set(['rays', 'leaves']));
  });

  it('rechecks overdue on household day rollover without changing a Todo', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-11-02T05:59:30Z'));
    const list = data();
    list.todos = [{ ...todo, dueDate: '2026-11-01' }];
    const { wrapper } = await fixture('/todos', false, list);
    expect(wrapper.text()).toContain('Due Nov 1, 2026');
    await vi.advanceTimersByTimeAsync(60000);
    expect(wrapper.text()).toContain('Overdue');
    expect(completeTodo).not.toHaveBeenCalled();
  });

  it('refreshes member identity and excludes controls without row actions', async () => {
    const list = data();
    list.todos[0] = { ...todo, allowedActions: [] };
    const { wrapper } = await fixture('/todos', true, list);
    expect(wrapper.get('h3').text()).toContain('Jamie');
    expect(wrapper.findAll('button[aria-label^="Complete "]')).toHaveLength(1);
    vi.mocked(listTodos).mockResolvedValue({
      kind: 'success',
      data: {
        ...list,
        members: [{ ...profile, displayName: 'River', color: 'PINE', allowedActions: [] }],
      },
    });
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(wrapper.get('h3').text()).toContain('River');
    expect(wrapper.get('h3 .profile-color-swatch').attributes('style')).toContain('47, 107, 79');
  });
  it('makes no optimistic claim and discards completion after session loss', async () => {
    const { wrapper, session } = await fixture();
    let finish!: (value: Awaited<ReturnType<typeof completeTodo>>) => void;
    vi.mocked(completeTodo).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const button = wrapper.get('button[aria-label^="Complete Read"]');
    await button.trigger('click');
    await button.trigger('click');
    expect(completeTodo).toHaveBeenCalledOnce();
    expect(completeTodo).toHaveBeenCalledWith(
      expect.objectContaining({ isCurrent: expect.any(Function) }),
      'first',
      3,
    );
    expect(wrapper.find('[data-effect]').exists()).toBe(false);
    expect(wrapper.text()).toContain('Saving…');
    await session.signOut();
    finish({ kind: 'success', data: { todoId: 'first', alreadyCompleted: false } });
    await flushPromises();
    expect(wrapper.find('[data-effect]').exists()).toBe(false);
  });
  it('keeps confirmed rows on a transient read failure but removes them on denial', async () => {
    const { wrapper } = await fixture();
    const refresh = wrapper.get('button');
    vi.mocked(listTodos)
      .mockResolvedValueOnce(failure)
      .mockResolvedValueOnce({ ...failure, denied: true });
    await refresh.trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('Read a book');
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(wrapper.text()).not.toContain('Read a book');
    expect(wrapper.text()).not.toContain('All caught up!');
  });
});

describe('Todo corrections and history', () => {
  const completed = {
    ...todo,
    assignee: profile,
    status: TodoStatus.complete,
    completedBy: profile,
    completedAt: '2026-12-14T02:10:00.000Z',
    allowedActions: [Capability.todoReopen],
  };

  it('shows only returned actions, family time and current identities, then reloads after undo', async () => {
    const other = {
      ...completed,
      title: 'Feed the cat',
      todoId: 'other',
      allowedActions: [],
      completedBy: { ...profile, displayName: 'Alex' },
    };
    vi.mocked(listTodoHistory)
      .mockResolvedValueOnce({ kind: 'success', data: { todos: [completed, other], labels: [] } })
      .mockResolvedValueOnce({ kind: 'success', data: { todos: [other], labels: [] } });
    const { wrapper } = await fixture('/todos/history');
    const rows = wrapper.findAll('li');
    expect(rows[0].text()).toContain('Completed by Jamie');
    expect(rows[0].text()).toContain('Dec 13, 2026');
    expect(rows[1].text()).toContain('Completed by Alex');
    expect(rows[1].find('button').exists()).toBe(false);
    await rows[0].get('button').trigger('click');
    const undo = rows[0].get('button[data-action="reopen"]');
    expect(undo.text()).toBe('Undo');
    vi.mocked(mutateTodo).mockResolvedValue({ kind: 'success', data: undefined });
    await undo.trigger('click');
    await flushPromises();
    expect(mutateTodo).toHaveBeenCalledWith(expect.anything(), completed, 'reopen');
    expect(wrapper.findAll('li')).toHaveLength(1);
    expect(wrapper.text()).toContain('Completion undone.');
    expect(document.activeElement).toBe(wrapper.get('h2').element);
  });

  it('distinguishes read failure, retry and empty history', async () => {
    vi.mocked(listTodoHistory)
      .mockResolvedValueOnce(failure)
      .mockResolvedValueOnce({ kind: 'success', data: { todos: [], labels: [] } });
    const { wrapper } = await fixture('/todos/history', true);
    expect(wrapper.get('[role=alert]').text()).toContain(messages.todos.historyFailed);
    expect(wrapper.text()).not.toContain(messages.todos.historyEmpty);
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain(messages.todos.historyEmpty);
    expect(wrapper.get('h2').text()).toBe('Family history');
  });

  it('keeps an edited draft after conflict and never silently overwrites the new version', async () => {
    const list = data();
    list.todos = [{ ...todo, dueDate: '2026-12-13', allowedActions: [Capability.todoEdit] }];
    const { wrapper } = await fixture('/todos', true, list);
    await wrapper.get('li button').trigger('click');
    await wrapper.get('[data-action=edit]').trigger('click');
    await flushPromises();
    const form = wrapper.get('dialog form');
    await form.get('#todo-title').setValue('   Read two books   ');
    await form.get('#todo-date').setValue('');
    vi.mocked(mutateTodo).mockResolvedValueOnce({
      ...failure,
      conflict: true,
      current: { ...todo, title: 'Latest title', version: 4 },
    });
    await form.trigger('submit');
    await flushPromises();
    expect(mutateTodo).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ version: 3 }),
      'edit',
      { title: 'Read two books', assigneeMemberId: 'child' },
    );
    expect(form.get('[role=alert]').text()).toContain('Latest title');
    expect((form.get('#todo-title').element as HTMLInputElement).value).toBe(
      '   Read two books   ',
    );
    await form.trigger('submit');
    expect(mutateTodo).toHaveBeenCalledOnce();
  });

  it('requires confirmation for deletion and clears the removed row even if the refresh fails', async () => {
    const list = data();
    list.todos = [{ ...todo, allowedActions: [Capability.todoDelete] }];
    const { wrapper } = await fixture('/todos', true, list);
    await wrapper.get('li button').trigger('click');
    await wrapper.get('[data-action=delete]').trigger('click');
    await flushPromises();
    await wrapper.get('dialog button[type=button]').trigger('click');
    await flushPromises();
    expect(mutateTodo).not.toHaveBeenCalled();
    await wrapper.get('li button').trigger('click');
    await wrapper.get('[data-action=delete]').trigger('click');
    await flushPromises();
    vi.mocked(mutateTodo).mockResolvedValue({ kind: 'success', data: undefined });
    vi.mocked(listTodos).mockResolvedValueOnce(failure);
    await wrapper.get('dialog form').trigger('submit');
    await flushPromises();
    expect(mutateTodo).toHaveBeenCalledOnce();
    expect(wrapper.text()).not.toContain(todo.title);
    expect(wrapper.text()).toContain('Todo deleted.');
    expect(wrapper.get('[role=alert]').text()).toContain(messages.todos.readFailed);
  });

  it('keeps a saving edit modal open on Escape and disables every competing change until recovery', async () => {
    const list = data();
    list.todos = list.todos.map((row) => ({
      ...row,
      allowedActions: [Capability.todoComplete, Capability.todoEdit, Capability.todoArchive],
    }));
    const { wrapper } = await fixture('/todos', true, list);
    const trigger = wrapper.get('button[aria-label="Actions for Read a book"]');
    await trigger.trigger('click');
    await wrapper.get('[data-action=edit]').trigger('click');
    await flushPromises();
    let finish!: (result: typeof failure) => void;
    vi.mocked(mutateTodo).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const form = wrapper.get('dialog form');
    await form.get('#todo-title').setValue('Read chapter three');
    await form.trigger('submit');
    const cancel = new Event('cancel', { cancelable: true });
    wrapper.get('dialog').element.dispatchEvent(cancel);
    await flushPromises();
    expect(cancel.defaultPrevented).toBe(true);
    expect(wrapper.get('dialog').attributes('open')).toBeDefined();
    expect(wrapper.get('dialog button[type=submit]').attributes('disabled')).toBeDefined();
    for (const button of wrapper.findAll(
      '.todo-heading button,.todo-more,.todo-complete,[data-action]',
    )) {
      expect(button.attributes('disabled')).toBeDefined();
    }
    await form.trigger('submit');
    expect(mutateTodo).toHaveBeenCalledOnce();
    finish(failure);
    await flushPromises();
    expect(form.get('[role=alert]').text()).toContain(messages.todos.failed);
    expect((form.get('#todo-title').element as HTMLInputElement).value).toBe('Read chapter three');
    await wrapper.get('dialog').trigger('cancel');
    expect(wrapper.find('dialog').exists()).toBe(false);
    expect(document.activeElement).toBe(trigger.element);
    for (const button of wrapper.findAll('.todo-heading button,.todo-more,.todo-complete')) {
      expect(button.attributes('disabled')).toBeUndefined();
    }
  });

  it('blocks other history actions while saving and shows only current controls after refresh', async () => {
    const second = { ...completed, title: 'Feed the cat', todoId: 'other' };
    vi.mocked(listTodoHistory)
      .mockResolvedValueOnce({ kind: 'success', data: { todos: [completed, second], labels: [] } })
      .mockResolvedValueOnce({
        kind: 'success',
        data: { todos: [{ ...completed, version: 5 }, second], labels: [] },
      });
    const { wrapper } = await fixture('/todos/history');
    const buttons = wrapper.findAll('.todo-more');
    await buttons[0].trigger('click');
    let finish!: (result: typeof failure) => void;
    vi.mocked(mutateTodo).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await wrapper.get('[data-action=reopen]').trigger('click');
    expect(buttons[1].attributes('disabled')).toBeDefined();
    expect(wrapper.get('.todo-heading button').attributes('disabled')).toBeDefined();
    finish({ ...failure, conflict: true });
    await flushPromises();
    expect(wrapper.get('li [role=alert]').text()).toContain(messages.todoApi.conflict);
    await wrapper.get('.todo-heading button').trigger('click');
    await flushPromises();
    expect(wrapper.find('li [role=alert]').exists()).toBe(false);
    await wrapper.get('.todo-more').trigger('click');
    expect(wrapper.get('[data-action=reopen]').attributes('disabled')).toBeUndefined();
  });
  it('explains a changed assignee and date even when the title is unchanged, preserving the draft', async () => {
    const list = data();
    list.members.push({
      ...profile,
      memberId: 'other',
      displayName: 'River',
      allowedActions: [Capability.todoAssign],
    });
    list.todos = [{ ...todo, allowedActions: [Capability.todoEdit] }];
    const { wrapper } = await fixture('/todos', true, list);
    await wrapper.get('li button').trigger('click');
    await wrapper.get('[data-action=edit]').trigger('click');
    await flushPromises();
    const form = wrapper.get('dialog form');
    await form.get('#todo-title').setValue('My draft');
    vi.mocked(mutateTodo).mockResolvedValueOnce({
      ...failure,
      conflict: true,
      current: { ...todo, assigneeMemberId: 'other', dueDate: '2026-12-19', version: 4 },
    });
    await form.trigger('submit');
    await flushPromises();
    const alert = form.get('[role=alert]').text();
    expect(alert).toContain(todo.title);
    expect(alert).toContain('Active');
    expect(alert).toContain('Assigned to River');
    expect(alert).toContain('Due Dec 19, 2026');
    expect((form.get('#todo-title').element as HTMLInputElement).value).toBe('My draft');
    expect((form.get('#todo-member-0').element as HTMLInputElement).checked).toBe(true);
    expect((form.get('#todo-date').element as HTMLInputElement).value).toBe('');
  });

  it('shows the current completed status and returned live assignee after an archive conflict', async () => {
    const list = data();
    list.todos = [{ ...todo, allowedActions: [Capability.todoArchive] }];
    const { wrapper } = await fixture('/todos', true, list);
    vi.mocked(mutateTodo).mockResolvedValueOnce({
      ...failure,
      conflict: true,
      current: { ...completed, assignee: { ...profile, displayName: 'New name' }, version: 4 },
    });
    await wrapper.get('li button').trigger('click');
    await wrapper.get('[data-action=archive]').trigger('click');
    await flushPromises();
    const alert = wrapper.get('li [role=alert]').text();
    expect(alert).toContain(todo.title);
    expect(alert).toContain('Completed');
    expect(alert).toContain('Assigned to New name');
    expect(alert).toContain('No due date');
  });

  it('shows archive details on a competing completion without claiming completion', async () => {
    const { wrapper } = await fixture();
    vi.mocked(completeTodo).mockResolvedValueOnce({
      ...failure,
      conflict: true,
      current: {
        ...todo,
        status: TodoStatus.archived,
        assignee: profile,
        version: 4,
        archivedBy: profile,
        archivedAt: '2026-12-14T02:10:00.000Z',
        preArchiveStatus: TodoStatus.active,
      },
    });
    await wrapper.get('.todo-complete').trigger('click');
    await flushPromises();
    const alert = wrapper.get('li [role=alert]').text();
    expect(alert).toContain('Archived');
    expect(alert).toContain('Assigned to Jamie');
    expect(alert).toContain('No due date');
    expect(wrapper.find('[data-effect]').exists()).toBe(false);
  });

  it('never shows opaque ids or the former assignee as a fallback after a history reassignment', async () => {
    vi.mocked(listTodoHistory).mockResolvedValueOnce({
      kind: 'success',
      data: { todos: [completed], labels: [] },
    });
    const { wrapper } = await fixture('/todos/history', true);
    vi.mocked(mutateTodo).mockResolvedValueOnce({
      ...failure,
      conflict: true,
      current: { ...todo, assigneeMemberId: 'private-reference', version: 5 },
    });
    await wrapper.get('.todo-more').trigger('click');
    await wrapper.get('[data-action=reopen]').trigger('click');
    await flushPromises();
    const alert = wrapper.get('li [role=alert]').text();
    expect(alert).toContain('Refresh to see the assignee');
    expect(alert).not.toContain('private-reference');
    expect(alert).not.toContain('Jamie');
  });
});
