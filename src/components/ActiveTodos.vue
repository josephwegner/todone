<script setup lang="ts">
import { todoConflictDetails } from '../presentation/todoConflict';
import { Check, Ellipsis } from '@lucide/vue';
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { Capability, hasCapability } from '../../shared/authorizationCapabilities';
import {
  isOverdue,
  type ActiveTodo,
  type TodoLabelOption,
  type TodoList,
} from '../../shared/todoContract';
import { messages } from '../i18n/messages';
import { completionEffect } from '../presentation/todoEffects';
import { completeTodo } from '../services/todoClient';
import { useSessionController } from '../session/injection';
import TodoActions from './TodoActions.vue';
import TodoIdentity from './TodoIdentity.vue';

const props = defineProps<{
  list: TodoList;
  labels: TodoLabelOption[];
  filtered: boolean;
  family: boolean;
  timezone: string;
  refreshing: boolean;
  writing: boolean;
}>();
const emit = defineEmits<{
  writing: [busy: boolean];
  unavailable: [message: string];
  focusHeading: [];
  reload: [message?: string];
}>();
const session = useSessionController();
const copy = messages.todos;
const rows = ref<globalThis.HTMLElement | null>(null);
const announcement = ref('');
const changing = ref(false);
function setChanging(busy: boolean) {
  changing.value = busy;
  emit('writing', busy);
}
const conflicts = reactive(new Map<string, string>());
const outcomes = reactive(
  new Map<string, 'saving' | 'failed' | 'conflict' | 'confirmed' | 'already' | 'removed'>(),
);
const timers = new Set<ReturnType<typeof globalThis.setTimeout>>();
const CONFIRMATION_MS = 1600;
const now = ref(new Date());
const dateFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});

const labelNames = computed(
  () => new Map(props.labels.map((label) => [label.labelId, label.displayName])),
);
function present(todo: ActiveTodo) {
  const labelName = todo.labelId ? (labelNames.value.get(todo.labelId) ?? '') : '';
  const overdue = isOverdue(todo.dueDate, props.timezone, now.value);
  let due = copy.undated;
  if (todo.dueDate) {
    // Format the calendar value without shifting it to the device timezone.
    const formatted = dateFormat.format(new Date(todo.dueDate + 'T00:00:00Z'));
    due = (overdue ? copy.overdue : copy.due).replace('{date}', formatted);
  }
  return { ...todo, due, overdue, labelName };
}
// Keep date formatting independent of mutation feedback.
const datedGroups = computed(() => {
  const members = props.list.members.map((member) => ({
    member,
    todos: [] as ReturnType<typeof present>[],
  }));
  const byId = new Map(members.map((group) => [group.member.memberId, group]));
  for (const todo of props.list.todos) byId.get(todo.assigneeMemberId)?.todos.push(present(todo));
  return members;
});
const groups = computed(() =>
  datedGroups.value.map(({ member, todos }) => ({
    member,
    todos: todos
      .filter((todo) => outcomes.get(todo.todoId) !== 'removed')
      .map((todo) => {
        const outcome = outcomes.get(todo.todoId);
        return { ...todo, outcome, completed: outcome === 'confirmed' || outcome === 'already' };
      }),
  })),
);
const empty = computed(() => groups.value.every((group) => group.todos.length === 0));
watch(
  () => props.list,
  () => {
    outcomes.clear();
    conflicts.clear();
    announcement.value = '';
  },
);
function updateWriting() {
  emit('writing', timers.size > 0 || [...outcomes.values()].includes('saving'));
}
function updateDate() {
  now.value = new Date();
}
let clock: ReturnType<typeof globalThis.setInterval>;
let current = true;
onMounted(() => {
  clock = globalThis.setInterval(updateDate, 60_000);
  globalThis.document.addEventListener('visibilitychange', updateDate);
});
onBeforeUnmount(() => {
  current = false;
  globalThis.clearInterval(clock);
  globalThis.document.removeEventListener('visibilitychange', updateDate);
  for (const timer of timers) globalThis.clearTimeout(timer);
});

// Find the next enabled action in actual reading order, even across member groups.
function focusNext(button: globalThis.HTMLButtonElement) {
  const actions = Array.from(
    rows.value?.querySelectorAll<globalThis.HTMLButtonElement>('.todo-complete') ?? [],
  );
  const index = actions.indexOf(button);
  const next =
    actions.slice(index + 1).find((action) => !action.disabled) ??
    actions
      .slice(0, index)
      .reverse()
      .find((action) => !action.disabled);
  if (next) next.focus();
  else emit('focusHeading');
}

async function complete(todo: ActiveTodo, event: globalThis.MouseEvent) {
  const trigger = event.currentTarget as globalThis.HTMLButtonElement;
  const button = trigger
    .closest('.todo-row')
    ?.querySelector<globalThis.HTMLButtonElement>('.todo-complete');
  if (!button) return;
  const id = todo.todoId;
  if (
    props.refreshing ||
    changing.value ||
    session.capabilitiesStale.value ||
    !hasCapability(todo.allowedActions, Capability.todoComplete)
  )
    return;
  const outcome = outcomes.get(id);
  if (outcome && outcome !== 'failed' && outcome !== 'conflict') return;
  const previousFocus = globalThis.document.activeElement;
  const request = session.requestContext();
  conflicts.delete(id);
  outcomes.set(id, 'saving');
  updateWriting();
  const result = await completeTodo(request, id, todo.version);
  if (!current || !request.isCurrent()) return;
  const restoreFocus =
    globalThis.document.activeElement === globalThis.document.body ||
    globalThis.document.activeElement === previousFocus;
  if (result.kind === 'error') {
    if (result.denied) {
      emit('unavailable', copy.unavailable);
      return;
    }
    if (result.current) conflicts.set(id, todoConflictDetails(result.current, props.list.members));
    outcomes.set(id, result.conflict ? 'conflict' : 'failed');
    updateWriting();
    await nextTick();
    if (restoreFocus) button.focus();
    return;
  }
  const already = result.data.alreadyCompleted;
  outcomes.set(id, already ? 'already' : 'confirmed');
  announcement.value = (already ? copy.already : copy.confirmed).replace(
    '{title}',
    () => todo.title,
  );
  const timer = globalThis.setTimeout(() => {
    outcomes.set(id, 'removed');
    timers.delete(timer);
    updateWriting();
  }, CONFIRMATION_MS);
  timers.add(timer);
  await nextTick();
  if (restoreFocus) focusNext(button);
}
</script>

<template>
  <p
    role="status"
    aria-atomic="true"
    class="status-region break-words"
    :class="{ 'sr-only': !announcement && !refreshing }"
  >
    {{ refreshing ? copy.refreshing : announcement }}
  </p>
  <h3 v-if="filtered && empty" class="page-heading text-xl">{{ copy.filteredEmpty }}</h3>
  <div v-else ref="rows" class="todo-groups" :class="{ 'todo-groups--family': family }">
    <h3 v-if="!family && empty" class="page-heading text-xl">{{ copy.empty }}</h3>
    <section v-for="group in groups" :key="group.member.memberId" class="todo-group">
      <h3 v-if="family" class="text-lg font-bold"><TodoIdentity :member="group.member" /></h3>
      <p v-if="!group.todos.length" class="body-secondary">{{ copy.none }}</p>
      <ul v-else class="todo-rows">
        <li
          v-for="todo in group.todos"
          :key="todo.todoId"
          class="todo-item"
          :class="{ 'todo-item--done': todo.completed }"
        >
          <div class="todo-clip">
            <div class="todo-row">
              <button
                v-if="hasCapability(todo.allowedActions, Capability.todoComplete)"
                type="button"
                class="todo-complete"
                :class="{ 'todo-complete--pop': todo.outcome === 'confirmed' }"
                :aria-label="
                  [
                    todo.completed ? copy.completed : copy.complete,
                    todo.title,
                    todo.due,
                    group.member.displayName,
                    group.member.username ? `@${group.member.username}` : undefined,
                  ]
                    .filter(Boolean)
                    .join(' ')
                "
                :disabled="
                  todo.completed ||
                  todo.outcome === 'saving' ||
                  refreshing ||
                  changing ||
                  session.capabilitiesStale.value
                "
                @click="complete(todo, $event)"
              >
                <Check v-if="todo.completed" :size="25" aria-hidden="true" />
                <Ellipsis v-if="todo.outcome === 'saving'" :size="22" aria-hidden="true" />
                <span
                  v-if="todo.outcome === 'confirmed'"
                  :data-effect="completionEffect(todo.todoId)"
                  aria-hidden="true"
                  class="todo-effect"
                >
                  <i v-for="i in 8" :key="i" :style="{ '--angle': i * 45 + 'deg' }"></i>
                </span>
              </button>
              <span v-else aria-hidden="true" />
              <div class="todo-main">
                <span class="todo-title">{{ todo.title }}</span>
                <span v-if="todo.labelName" class="todo-label">{{ todo.labelName }}</span>
              </div>
              <span class="todo-due" :class="{ 'todo-due--late': !todo.completed && todo.overdue }">
                <template v-if="todo.completed">{{ copy.completed }}</template>
                <span v-else-if="todo.outcome === 'saving'" role="status">{{ copy.saving }}</span>
                <template v-else>{{ todo.due }}</template>
              </span>
              <TodoActions
                v-if="!todo.completed"
                :key="todo.version"
                :todo="todo"
                :members="list.members"
                :family="family"
                :disabled="refreshing || writing"
                @writing="setChanging"
                @reload="emit('reload', $event)"
                @unavailable="emit('unavailable', $event)"
              />
              <p v-if="todo.outcome === 'conflict'" role="alert" class="todo-retry text-danger">
                {{ copy.changed }} {{ conflicts.get(todo.todoId) }}
              </p>
              <div v-else-if="todo.outcome === 'failed'" class="form-actions todo-retry">
                <p role="alert" class="text-danger">{{ copy.completeFailed }}</p>
                <button
                  type="button"
                  class="secondary"
                  :disabled="refreshing || changing || session.capabilitiesStale.value"
                  @click="complete(todo, $event)"
                >
                  {{ messages.session.retry }}
                </button>
              </div>
            </div>
          </div>
        </li>
      </ul>
    </section>
  </div>
</template>
