<script setup lang="ts">
import { todoConflictDetails } from '../presentation/todoConflict';
import { computed, nextTick, onBeforeUnmount, ref } from 'vue';
import type { RouteLocationRaw } from 'vue-router';
import { Capability, hasCapability } from '../../shared/authorizationCapabilities';
import {
  isValidTodoTitle,
  isValidDueDate,
  MAX_TODO_TITLE_LENGTH,
  type CreateTodoInput,
  type EditTodoInput,
  type ActiveTodo,
  type TodoMember,
} from '../../shared/todoContract';
import { messages } from '../i18n/messages';
import { createTodo, mutateTodo } from '../services/todoClient';
import { useSessionController } from '../session/injection';
import TodoIdentity from './TodoIdentity.vue';
import TodoLabelField from './TodoLabelField.vue';

const props = defineProps<{
  members: TodoMember[];
  cancelTo?: RouteLocationRaw;
  todo?: ActiveTodo;
}>();
const emit = defineEmits<{
  created: [];
  edited: [];
  cancel: [];
  refresh: [];
  writing: [busy: boolean];
  unavailable: [message: string];
}>();
const session = useSessionController();
const copy = messages.todos;
const assignable = computed(() =>
  props.members.filter((m) => hasCapability(m.allowedActions, Capability.todoAssign)),
);
const title = ref(props.todo?.title ?? '');
const member = ref(props.todo?.assigneeMemberId ?? '');
const date = ref(props.todo?.dueDate ?? '');
const labelId = ref(props.todo?.labelId ?? '');
const conflict = ref(false);
const dateInput = ref<globalThis.HTMLInputElement | null>(null);
const alert = ref<globalThis.HTMLElement | null>(null);
const busy = ref(false);
const error = ref('');
const fields = ref<Record<string, string>>({});
const fieldIds: Record<string, string> = {
  title: 'todo-title',
  assigneeMemberId: 'todo-member-0',
  dueDate: 'todo-date',
};
const input = computed<CreateTodoInput>(() => ({
  title: title.value.trim(),
  assigneeMemberId: member.value,
  ...(date.value ? { dueDate: date.value } : {}),
  ...(labelId.value ? { labelId: labelId.value } : {}),
}));
const editInput = computed<EditTodoInput>(() => {
  const draft: EditTodoInput = {
    title: title.value.trim(),
    assigneeMemberId: member.value,
    ...(date.value ? { dueDate: date.value } : {}),
  };
  if (props.todo && labelId.value !== (props.todo.labelId ?? '')) {
    draft.labelId = labelId.value || null;
  }
  return draft;
});
// Reuse a key only for the same normalized draft, including after a lost response.
let previous: { input: CreateTodoInput; key: string } | null = null;
const retry = computed(
  () => error.value && previous && !Object.keys(fields.value).length && unchanged(input.value),
);
function unchanged(draft: CreateTodoInput) {
  return (
    previous?.input.title === draft.title &&
    previous.input.assigneeMemberId === draft.assigneeMemberId &&
    previous.input.dueDate === draft.dueDate &&
    previous.input.labelId === draft.labelId
  );
}
let current = true;
onBeforeUnmount(() => {
  current = false;
});

async function showError(message: string) {
  error.value = message;
  await nextTick();
  alert.value?.focus();
}

function creationKey(draft: CreateTodoInput) {
  if (!previous || !unchanged(draft))
    previous = { input: draft, key: globalThis.crypto.randomUUID() };
  return previous.key;
}

async function save() {
  if (busy.value || session.capabilitiesStale.value || conflict.value) return;
  if (props.todo && !hasCapability(props.todo.allowedActions, Capability.todoEdit)) return;
  fields.value = {};
  error.value = '';
  const draft = input.value;
  if (!isValidTodoTitle(draft.title)) fields.value.title = messages.todoApi.title;
  if (!assignable.value.some((m) => m.memberId === draft.assigneeMemberId))
    fields.value.assigneeMemberId = messages.todoApi.assignee;
  if (dateInput.value?.validity.badInput || (draft.dueDate && !isValidDueDate(draft.dueDate)))
    fields.value.dueDate = messages.todoApi.dueDate;
  if (Object.keys(fields.value).length) return showError(copy.validation);

  busy.value = true;
  emit('writing', true);
  const request = session.requestContext();
  const result = props.todo
    ? await mutateTodo(request, props.todo, 'edit', editInput.value)
    : await createTodo(request, draft, creationKey(draft));
  if (!current || !request.isCurrent()) return;
  if (result.kind === 'success') {
    if (props.todo) emit('edited');
    else emit('created');
    return;
  }
  busy.value = false;
  emit('writing', false);
  if (props.todo && result.conflict) {
    conflict.value = true;
    let message = messages.todoApi.conflict;
    if (result.current) message += ' ' + todoConflictDetails(result.current, props.members);
    return showError(message);
  }
  if (result.denied) return emit('unavailable', copy.unavailable);
  for (const field of result.fieldErrors ?? []) {
    if (Object.hasOwn(fieldIds, field.field)) fields.value[field.field] = field.message;
  }
  if (Object.keys(fields.value).length) return showError(copy.validation);
  await showError(copy.failed);
}
</script>

<template>
  <form novalidate autocomplete="off" @submit.prevent="save">
    <div v-if="error" ref="alert" role="alert" tabindex="-1" class="mb-5 text-danger">
      <p>{{ error }}</p>
      <a
        v-for="(message, key) in fields"
        :key="key"
        class="link flex items-center"
        :href="'#' + fieldIds[key]"
        @click.prevent="$el.querySelector('#' + fieldIds[key])?.focus()"
        >{{ message }}</a
      >
    </div>
    <p v-if="!assignable.length">{{ copy.noMembers }}</p>
    <div v-else class="grid min-w-0 gap-5">
      <div>
        <label for="todo-title" class="font-semibold">{{ copy.title }}</label>
        <input
          id="todo-title"
          v-model="title"
          type="text"
          required
          class="field"
          :disabled="busy"
          :aria-invalid="!!fields.title"
          :aria-describedby="fields.title ? 'todo-title-error' : 'todo-title-help'"
        />
        <p v-if="fields.title" id="todo-title-error" class="error">{{ fields.title }}</p>
        <p v-else id="todo-title-help" class="body-secondary mt-1 text-sm">
          {{ copy.titleHelp.replace('{limit}', String(MAX_TODO_TITLE_LENGTH)) }}
        </p>
      </div>
      <fieldset :disabled="busy" class="min-w-0">
        <legend class="font-semibold">{{ copy.assign }}</legend>
        <div class="todo-options">
          <label v-for="(person, index) in assignable" :key="person.memberId" class="todo-option">
            <input
              :id="'todo-member-' + index"
              v-model="member"
              type="radio"
              name="assignee"
              :value="person.memberId"
              required
              :aria-invalid="!!fields.assigneeMemberId"
              :aria-describedby="fields.assigneeMemberId ? 'todo-assignee-error' : undefined"
            />
            <TodoIdentity :member="person" />
          </label>
        </div>
        <p v-if="fields.assigneeMemberId" id="todo-assignee-error" class="error">
          {{ fields.assigneeMemberId }}
        </p>
      </fieldset>
      <TodoLabelField
        v-model="labelId"
        input-id="todo-label"
        :disabled="busy"
        @unavailable="emit('unavailable', $event)"
      />
      <div>
        <label for="todo-date" class="font-semibold">{{ copy.dueDate }}</label>
        <input
          id="todo-date"
          ref="dateInput"
          v-model="date"
          type="date"
          class="field"
          :disabled="busy"
          :aria-invalid="!!fields.dueDate"
          :aria-describedby="fields.dueDate ? 'todo-date-error' : undefined"
        />
        <p v-if="fields.dueDate" id="todo-date-error" class="error">{{ fields.dueDate }}</p>
      </div>
    </div>
    <div class="form-actions mt-6">
      <button
        v-if="assignable.length && !conflict"
        type="submit"
        class="primary"
        :disabled="busy || session.capabilitiesStale.value"
      >
        {{ busy ? copy.saving : retry ? messages.session.retry : todo ? copy.save : copy.create }}
      </button>
      <button v-if="conflict" class="secondary" type="button" @click="emit('refresh')">
        {{ copy.discard }}
      </button>
      <button v-if="todo && !busy" type="button" class="link" @click="emit('cancel')">
        {{ messages.familyManagement.cancel }}
      </button>
      <RouterLink
        v-else-if="!busy && cancelTo"
        :to="cancelTo"
        replace
        class="link inline-flex items-center"
        >{{ messages.familyManagement.cancel }}</RouterLink
      >
      <span v-else role="status" class="sr-only">{{ copy.saving }}</span>
    </div>
  </form>
</template>
