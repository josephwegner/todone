import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { Capability } from '../../shared/authorizationCapabilities';
import { TodoStatus, type ActiveTodo } from '../../shared/todoContract';
import { syntheticAccounts } from '../helpers/browserSession';
import { assignee } from '../helpers/todoFixtures';
import { bedtime, labelState, openLabelPage } from '../helpers/todoLabelFixtures';

async function checkAccessibility(page: Page, info: TestInfo, state: string) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(results.violations, JSON.stringify(results.violations, null, 2)).toEqual([]);
  const viewport = page.viewportSize()!;
  await page.screenshot({ path: info.outputPath(`${state}.png`), fullPage: true });
  await page.setViewportSize({ width: 320, height: 844 });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    .toBe(true);
  await page.screenshot({ path: info.outputPath(`${state}-320.png`), fullPage: true });
  await page.setViewportSize({ width: 640, height: 900 });
  await page.evaluate(() => {
    document.documentElement.style.zoom = '2';
  });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    .toBe(true);
  await page.screenshot({ path: info.outputPath(`${state}-zoom.png`), fullPage: true });
  await page.evaluate(() => {
    document.documentElement.style.zoom = '';
  });
  await page.setViewportSize(viewport);
}

test('label suggestions, create and clear controls are accessible at compact reflow', async ({
  page,
}, info) => {
  await openLabelPage(page, 'parentone', labelState());
  await page
    .getByRole('navigation', { name: 'Application' })
    .getByRole('link', { name: 'Create Todo' })
    .click();
  await page.getByLabel('Title', { exact: true }).fill('Read a chapter');
  await page.getByRole('radio', { name: assignee.displayName }).check();
  const label = page.getByLabel('Label (optional)', { exact: true });
  await label.fill('be');
  await expect(page.getByRole('button', { name: 'Select Bedtime', exact: true })).toBeVisible();
  await checkAccessibility(page, info, 'label-suggestions');
  await page.getByRole('button', { name: 'Select Bedtime', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Clear label', exact: true })).toBeVisible();
  await checkAccessibility(page, info, 'label-selected');
  await label.fill('Noon');
  await expect(
    page.getByRole('button', { name: 'Create label “Noon”', exact: true }),
  ).toBeVisible();
  await checkAccessibility(page, info, 'label-create');
});

test('child label filters and filtered-empty state are accessible at compact reflow', async ({
  page,
}, info) => {
  const child = syntheticAccounts.childtwo;
  const todo: ActiveTodo = {
    todoId: 'own',
    title: 'Brush teeth',
    assigneeMemberId: child.memberId,
    status: TodoStatus.active,
    version: 1,
    labelId: bedtime.labelId,
    allowedActions: [Capability.todoComplete],
  };
  await openLabelPage(page, 'childtwo', labelState({ todos: [todo] }));
  await page.getByLabel('Filter by label', { exact: true }).selectOption('morning');
  await expect(page.getByRole('heading', { name: 'No Todos match this label.' })).toBeVisible();
  await checkAccessibility(page, info, 'label-filtered-empty');
});
