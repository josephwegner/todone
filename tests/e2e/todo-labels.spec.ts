import { expect, test } from '@playwright/test';
import { TodoStatus, type ActiveTodo, type HistoricalTodo } from '../../shared/todoContract';
import { Capability } from '../../shared/authorizationCapabilities';
import { syntheticAccounts } from '../helpers/browserSession';
import { assignee } from '../helpers/todoFixtures';
import { bedtime, labelState, morning, openLabelPage } from '../helpers/todoLabelFixtures';

const labelInput = (page: import('@playwright/test').Page) =>
  page.getByLabel('Label (optional)', { exact: true });

test('a parent selects, creates, clears and validates a Todo label from the Todo form', async ({
  page,
}) => {
  const state = labelState({ labels: [bedtime] });
  await openLabelPage(page, 'parentone', state);
  await page.getByRole('link', { name: 'Todos', exact: true }).click();
  await page
    .getByRole('navigation', { name: 'Application' })
    .getByRole('link', { name: 'Create Todo' })
    .click();
  const title = page.getByLabel('Title', { exact: true });
  await title.fill('Read a chapter');
  await page.getByRole('radio', { name: assignee.displayName }).check();
  const label = labelInput(page);
  await label.fill('be');
  await page.getByRole('button', { name: 'Select Bedtime', exact: true }).click();
  await expect(page.locator('.todo-selected-label')).toContainText('Selected label: Bedtime');
  await page.getByRole('button', { name: 'Clear label', exact: true }).click();
  await expect(page.locator('.todo-selected-label')).toHaveCount(0);
  await label.fill('a'.repeat(41));
  await expect(page.getByRole('alert')).toContainText('Enter a label of 1 to 40 characters.');
  await expect(page.getByRole('button', { name: /^Create label/ })).toHaveCount(0);
  await label.fill('Morning');
  await expect(page.getByText('No labels match “Morning”.')).toBeVisible();
  await page.getByRole('button', { name: 'Create label “Morning”', exact: true }).click();
  await expect(page.locator('.todo-selected-label')).toContainText('Selected label: Morning');
  await page.getByRole('button', { name: 'Create Todo', exact: true }).click();
  await expect(page).toHaveURL(/\/todos$/);
  await expect(page.locator('.todo-label')).toHaveText('Morning');
  expect(
    state.writes.find((write) => write.path === '/api/v1/todos' && write.method === 'POST')?.body,
  ).toEqual({
    title: 'Read a chapter',
    assigneeMemberId: assignee.memberId,
    labelId: 'morning',
  });

  await page
    .getByRole('navigation', { name: 'Application' })
    .getByRole('link', { name: 'Create Todo' })
    .click();
  await title.fill('Pack a bag');
  await page.getByRole('radio', { name: assignee.displayName }).check();
  await labelInput(page).fill('bedtime');
  await expect(page.getByText('“Bedtime” already exists. Select it to use it.')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Create label/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Select Bedtime', exact: true }).click();
  await page.getByRole('button', { name: 'Create Todo', exact: true }).click();
  await expect(page).toHaveURL(/\/todos$/);
  expect(
    state.writes.filter((write) => write.path === '/api/v1/todos' && write.method === 'POST')[1]
      ?.body,
  ).toEqual({
    title: 'Pack a bag',
    assigneeMemberId: assignee.memberId,
    labelId: 'bedtime',
  });
});

test('a child filter features own-used labels, fails closed for sibling labels and clears back to the default list', async ({
  page,
}) => {
  const child = syntheticAccounts.childtwo;
  const ownTodo: ActiveTodo = {
    todoId: 'own-active',
    title: 'Brush teeth',
    assigneeMemberId: child.memberId,
    status: TodoStatus.active,
    version: 1,
    labelId: bedtime.labelId,
    allowedActions: [Capability.todoComplete],
  };
  const childIdentity = {
    memberId: child.memberId,
    displayName: child.displayName,
    color: child.color,
  };
  const ownHistory: HistoricalTodo = {
    ...ownTodo,
    todoId: 'own-history',
    title: 'Read at bedtime',
    status: TodoStatus.complete,
    version: 2,
    labelId: bedtime.labelId,
    assignee: childIdentity,
    completedBy: childIdentity,
    completedAt: '2026-12-10T23:20:00.000Z',
    allowedActions: [Capability.todoReopen],
  };
  const state = labelState({ todos: [ownTodo], history: [ownHistory] });
  await openLabelPage(page, 'childtwo', state);
  await expect(page.getByText('Brush teeth', { exact: true })).toBeVisible();
  await expect(page.locator('.todo-label')).toHaveText('Bedtime');
  const filter = page.getByLabel('Filter by label', { exact: true });
  expect(await filter.locator('option').allTextContents()).toEqual([
    'All labels',
    'Bedtime',
    'Morning',
  ]);
  expect(
    await filter.locator('optgroup').evaluateAll((groups) => groups.map((g) => g.label)),
  ).toEqual(['Used on your Todos', 'Other household labels']);
  await filter.selectOption(morning.labelId);
  await expect(page.getByRole('heading', { name: 'No Todos match this label.' })).toBeVisible();
  await expect(page.getByText('Brush teeth', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Clear filter', exact: true }).click();
  await expect(page.getByText('Brush teeth', { exact: true })).toBeVisible();
  await expect(filter).toBeFocused();
  await expect(page.getByRole('button', { name: 'Clear filter', exact: true })).toHaveCount(0);

  await page.getByRole('link', { name: 'History', exact: true }).click();
  await expect(page.getByText('Read at bedtime', { exact: true })).toBeVisible();
  const historyFilter = page.getByLabel('Filter by label', { exact: true });
  await historyFilter.selectOption(bedtime.labelId);
  await expect(page.getByText('Read at bedtime', { exact: true })).toBeVisible();
  await historyFilter.selectOption(morning.labelId);
  await expect(page.getByRole('heading', { name: 'No history matches this label.' })).toBeVisible();
  await page.getByRole('button', { name: 'Clear filter', exact: true }).click();
  await expect(page.getByText('Read at bedtime', { exact: true })).toBeVisible();
});

test('a parent changes and clears the label on a completed Todo from history', async ({ page }) => {
  const completed: HistoricalTodo = {
    todoId: 'books',
    title: 'Pack the library books',
    assigneeMemberId: assignee.memberId,
    status: TodoStatus.complete,
    version: 2,
    labelId: bedtime.labelId,
    assignee: {
      memberId: assignee.memberId,
      displayName: assignee.displayName,
      color: assignee.color,
    },
    completedBy: {
      memberId: assignee.memberId,
      displayName: assignee.displayName,
      color: assignee.color,
    },
    completedAt: '2026-12-10T23:20:00.000Z',
    allowedActions: [
      Capability.todoReopen,
      Capability.todoArchive,
      Capability.todoDelete,
      Capability.todoLabelAssign,
    ],
  };
  const state = labelState({ history: [completed] });
  await openLabelPage(page, 'parentone', state);
  await page.getByRole('link', { name: 'Todos', exact: true }).click();
  await page.getByRole('link', { name: 'History', exact: true }).click();
  await expect(page.locator('.todo-label')).toHaveText('Bedtime');
  await page.getByRole('button', { name: 'Actions for Pack the library books' }).press('Enter');
  const editLabel = page.getByRole('button', { name: 'Edit label…', exact: true });
  await editLabel.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Edit label' })).toBeVisible();
  await expect(dialog.locator('.todo-selected-label')).toContainText('Selected label: Bedtime');
  await labelInput(page).fill('mor');
  await page.getByRole('button', { name: 'Select Morning', exact: true }).click();
  await dialog.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByText('Label updated.', { exact: true })).toBeVisible();
  await expect(page.locator('.todo-label')).toHaveText('Morning');
  expect(state.writes.at(-1)).toEqual({
    method: 'PUT',
    path: '/api/v1/todos/books/label',
    body: { version: 2, labelId: morning.labelId },
  });
  await page.getByRole('button', { name: 'Actions for Pack the library books' }).press('Enter');
  await page.getByRole('button', { name: 'Edit label…', exact: true }).press('Enter');
  await page.getByRole('dialog').getByRole('button', { name: 'Clear label', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByText('Label updated.', { exact: true })).toBeVisible();
  expect(state.writes.at(-1)).toEqual({
    method: 'PUT',
    path: '/api/v1/todos/books/label',
    body: { version: 3, labelId: null },
  });
  await expect(page.locator('.todo-label')).toHaveCount(0);
});
