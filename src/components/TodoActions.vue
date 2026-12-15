<script setup lang="ts">
import { todoConflictDetails } from '../presentation/todoConflict';
import { computed, nextTick, onBeforeUnmount, ref } from 'vue';
import { Ellipsis } from '@lucide/vue';
import { Capability, hasCapability } from '../../shared/authorizationCapabilities';
import {
  TodoStatus,
  type ActiveTodo,
  type HistoricalTodo,
  type TodoMember,
  type TodoMutation,
} from '../../shared/todoContract';
import { messages } from '../i18n/messages';
import { mutateTodo } from '../services/todoClient';
import { useSessionController } from '../session/injection';
import TodoForm from './TodoForm.vue';
import TodoLabelField from './TodoLabelField.vue';

const props = defineProps<{
  todo: ActiveTodo | HistoricalTodo;
  members?: TodoMember[];
  family: boolean;
  disabled: boolean;
}>();
const emit = defineEmits<{
  writing: [busy: boolean];
  reload: [message?: string];
  unavailable: [message: string];
}>();
const session = useSessionController();
const copy = messages.todos;
const expanded = ref(false);
const busy = ref(false);
const disabled = computed(() => busy.value || props.disabled || session.capabilitiesStale.value);
const trigger = ref<globalThis.HTMLButtonElement | null>(null);
const dialog = ref<globalThis.HTMLDialogElement | null>(null);
const modal = ref<'edit' | 'delete' | 'label' | null>(null);
const labelSelection = ref(props.todo.labelId ?? '');
const alert = ref<globalThis.HTMLElement | null>(null);
const error = ref('');
const conflict = ref(false);
const actions = computed(() => {
  const candidates = [
    { name: 'edit', grant: Capability.todoEdit, label: copy.edit },
    { name: 'reopen', grant: Capability.todoReopen, label: props.family ? copy.reopen : copy.undo },
    { name: 'restore', grant: Capability.todoRestore, label: copy.restore },
    { name: 'archive', grant: Capability.todoArchive, label: copy.archive },
    { name: 'delete', grant: Capability.todoDelete, label: copy.delete },
    { name: 'label', grant: Capability.todoLabelAssign, label: copy.editLabel },
  ] as const;
  return candidates.filter(
    ({ name, grant }) =>
      hasCapability(props.todo.allowedActions, grant) &&
      (name !== 'label' || props.todo.status === TodoStatus.complete),
  );
});

let current = true;
onBeforeUnmount(() => {
  current = false;
  dialog.value?.close();
});

function setBusy(value: boolean) {
  busy.value = value;
  emit('writing', value);
}
function cancel() {
  if (busy.value) return;
  dialog.value?.close();
  expanded.value = false;
  modal.value = null;
  error.value = '';
  conflict.value = false;
  trigger.value?.focus();
}
function reload(message?: string) {
  dialog.value?.close();
  emit('reload', message);
}
async function select(action: TodoMutation) {
  if (disabled.value) return;
  if (action === 'edit' || action === 'delete' || action === 'label') {
    modal.value = action;
    if (action === 'label') labelSelection.value = props.todo.labelId ?? '';
    await nextTick();
    dialog.value?.showModal();
    return;
  }
  await change(action);
}

async function applyLabel() {
  if (
    disabled.value ||
    session.capabilitiesStale.value ||
    !actions.value.some((item) => item.name === 'label')
  )
    return;
  error.value = '';
  setBusy(true);
  const request = session.requestContext();
  const result = await mutateTodo(request, props.todo, 'label', {
    labelId: labelSelection.value || null,
  });
  if (!current || !request.isCurrent()) return;
  if (result.kind === 'success') {
    reload(copy.labelUpdated);
    return;
  }
  setBusy(false);
  if (result.denied) return emit('unavailable', copy.unavailable);
  if (modal.value) {
    dialog.value?.close();
    modal.value = null;
  }
  conflict.value = result.conflict;
  error.value = result.conflict ? messages.todoApi.conflict : result.message;
  await nextTick();
  alert.value?.focus();
}

async function change(action: Exclude<TodoMutation, 'edit' | 'label'>) {
  if (disabled.value || conflict.value || !actions.value.some((item) => item.name === action))
    return;
  error.value = '';
  setBusy(true);
  const request = session.requestContext();
  const result = await mutateTodo(request, props.todo, action);
  if (!current || !request.isCurrent()) return;
  if (result.kind === 'success') {
    const messagesByAction = {
      archive: copy.archived,
      restore: copy.restored,
      reopen: props.family ? copy.reopened : copy.undone,
      delete: copy.deleted,
    };
    reload(messagesByAction[action]);
    return;
  }
  setBusy(false);
  if (result.denied) return emit('unavailable', copy.unavailable);
  if (modal.value) {
    dialog.value?.close();
    modal.value = null;
  }
  conflict.value = result.conflict;
  error.value = result.conflict ? messages.todoApi.conflict : result.message;
  if (result.current) error.value += ' ' + todoConflictDetails(result.current, props.members);
  await nextTick();
  alert.value?.focus();
}
</script>
<template>
  <template v-if="actions.length">
    <button
      ref="trigger"
      type="button"
      class="link todo-more"
      :aria-label="copy.actions.replace('{title}', () => todo.title)"
      :aria-expanded="expanded"
      :disabled="disabled"
      @click="expanded = !expanded"
    >
      <Ellipsis aria-hidden="true" :size="24" />
    </button>
    <div v-if="expanded" class="todo-action-panel" @keydown.esc="!modal && cancel()">
      <p v-if="error" ref="alert" role="alert" tabindex="-1" class="text-danger">{{ error }}</p>
      <div class="form-actions">
        <button
          v-if="conflict"
          type="button"
          class="secondary"
          :disabled="disabled"
          @click="reload()"
        >
          {{ copy.refreshList }}
        </button>
        <template v-else>
          <button
            v-for="action in actions"
            :key="action.name"
            type="button"
            :class="action.name === 'delete' ? 'link todo-delete' : 'secondary'"
            :data-action="action.name"
            :disabled="disabled"
            @click="select(action.name)"
          >
            {{ action.label }}
          </button>
        </template>
        <span v-if="busy && !modal" role="status">{{ copy.saving }}</span>
      </div>
      <dialog
        v-if="modal"
        ref="dialog"
        class="todo-dialog surface-card"
        :aria-label="
          modal === 'edit'
            ? copy.editHeading
            : modal === 'label'
              ? copy.editLabelHeading
              : copy.deleteHeading
        "
        @cancel.prevent="cancel"
      >
        <template v-if="modal === 'edit' && todo.status === TodoStatus.active && members">
          <h3 class="page-heading mb-5 text-xl">{{ copy.editHeading }}</h3>
          <TodoForm
            :todo="todo"
            :members="members"
            @cancel="cancel"
            @edited="reload(copy.updated)"
            @refresh="reload()"
            @writing="setBusy"
            @unavailable="emit('unavailable', $event)"
          />
        </template>
        <form v-else-if="modal === 'label'" @submit.prevent="applyLabel">
          <h3 class="page-heading text-xl">{{ copy.editLabelHeading }}</h3>
          <p class="my-3 font-semibold">{{ todo.title }}</p>
          <TodoLabelField
            v-model="labelSelection"
            input-id="history-label"
            :disabled="busy"
            @unavailable="emit('unavailable', $event)"
          />
          <div class="form-actions mt-6">
            <button type="button" class="secondary" :disabled="busy" autofocus @click="cancel">
              {{ messages.familyManagement.cancel }}
            </button>
            <button
              type="submit"
              class="primary"
              :disabled="disabled || labelSelection === (todo.labelId ?? '')"
            >
              {{ busy ? copy.saving : copy.save }}
            </button>
          </div>
        </form>
        <form v-else-if="modal === 'delete'" @submit.prevent="change('delete')">
          <h3 class="page-heading text-xl">{{ copy.deleteHeading }}</h3>
          <p class="my-4 font-semibold">{{ todo.title }}</p>
          <p>
            {{ copy.deleteHelp }}
            <template v-if="hasCapability(todo.allowedActions, Capability.todoArchive)">{{
              copy.archiveHint
            }}</template>
          </p>
          <div class="form-actions mt-6">
            <button type="button" class="secondary" :disabled="busy" autofocus @click="cancel">
              {{ messages.familyManagement.cancel }}
            </button>
            <button type="submit" class="primary todo-confirm" :disabled="disabled">
              {{ busy ? copy.saving : copy.deleteConfirm }}
            </button>
          </div>
        </form>
      </dialog>
    </div>
  </template>
</template>
