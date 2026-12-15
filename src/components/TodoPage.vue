<script setup lang="ts">
import { app } from '../../app.config';
import { computed, onBeforeUnmount, onMounted, ref, nextTick } from 'vue';
import { useRoute } from 'vue-router';
import { RefreshCw } from '@lucide/vue';
import { Capability, hasCapability } from '../../shared/authorizationCapabilities';
import type {
  TodoList,
  TodoMember,
  TodoLabelOption,
  HistoricalTodo,
} from '../../shared/todoContract';
import { messages } from '../i18n/messages';
import { AppRouteName } from '../router/routes';
import TodoHistory from './TodoHistory.vue';
import { todoCancelDestination } from '../router';
import type { CurrentMembership } from '../services/householdClient';
import type { Profile } from '../services/profileClient';
import { listTodoAssignees, listTodos, listTodoHistory } from '../services/todoClient';
import { useSessionController } from '../session/injection';
import TodoIdentity from './TodoIdentity.vue';
import TodoForm from './TodoForm.vue';
import ActiveTodos from './ActiveTodos.vue';

const props = defineProps<{
  membership: CurrentMembership;
  profile: Profile;
  creating: boolean;
  history: boolean;
  created: boolean;
}>();
const emit = defineEmits<{ created: []; signOut: [] }>();
const copy = messages.todos;
const session = useSessionController();
const route = useRoute();
const cancelTo = computed(() => todoCancelDestination(route.meta, session));
const heading = ref<globalThis.HTMLElement | null>(null);
const alert = ref<globalThis.HTMLElement | null>(null);
const records = ref<HistoricalTodo[] | null>(null);
const labelOptions = ref<TodoLabelOption[]>([]);
const selectedLabelId = ref('');
const filterSelect = ref<globalThis.HTMLSelectElement | null>(null);
const usedLabels = computed(() => labelOptions.value.filter((label) => label.usedByCaller));
const otherLabels = computed(() => labelOptions.value.filter((label) => !label.usedByCaller));
const announcement = ref('');
const list = ref<TodoList | null>(null);
const assignees = ref<TodoMember[] | null>(null);
const error = ref('');
const loading = ref(false);
const writing = ref(false);
const family = computed(() =>
  hasCapability(
    props.membership.capabilities,
    props.history ? Capability.todoHistoryHousehold : Capability.todoListHousehold,
  ),
);
const me = computed(
  () => list.value?.members.find((m) => m.memberId === props.membership.memberId) ?? props.profile,
);
const title = computed(() => {
  if (props.creating) return copy.create;
  if (props.history) return family.value ? copy.familyHistory : copy.myHistory;
  if (family.value) return copy.family;
  return app.child.link;
});
let current = true;

async function unavailable(message: string) {
  list.value = null;
  records.value = null;
  assignees.value = null;
  labelOptions.value = [];
  selectedLabelId.value = '';
  writing.value = false;
  error.value = message;
  await nextTick();
  alert.value?.focus();
}

// A confirmed change may remove, move or reorder the row. Never present the old
// version again if the follow-up read fails.
function reload(message = '') {
  writing.value = false;
  list.value = null;
  records.value = null;
  announcement.value = message;
  heading.value?.focus();
  void load();
}

async function load() {
  if (loading.value || writing.value) return;
  const retryingAssignment = props.creating && !!error.value;
  error.value = '';
  loading.value = true;
  const request = session.requestContext();
  const filter = selectedLabelId.value || undefined;
  const { mode, result } = props.creating
    ? { mode: 'assignees' as const, result: await listTodoAssignees(request) }
    : props.history
      ? { mode: 'history' as const, result: await listTodoHistory(request, undefined, filter) }
      : { mode: 'todos' as const, result: await listTodos(request, undefined, filter) };
  if (!current || !request.isCurrent()) return;
  loading.value = false;
  if (result.kind === 'success') {
    if (mode === 'assignees') assignees.value = result.data.members;
    else {
      labelOptions.value = result.data.labels;
      if (mode === 'history') records.value = result.data.todos;
      else list.value = result.data;
    }
    // Retry disappears during loading. Preserve any new keyboard destination.
    if (retryingAssignment && globalThis.document.activeElement === globalThis.document.body)
      heading.value?.focus();
    return;
  }
  if (result.denied) return unavailable(copy.unavailable);
  if (!list.value && !records.value)
    return unavailable(
      props.creating ? copy.membersFailed : props.history ? copy.historyFailed : copy.readFailed,
    );
  error.value = copy.stale;
}

async function applyFilter(labelId: string) {
  if (loading.value || writing.value || selectedLabelId.value === labelId) return;
  selectedLabelId.value = labelId;
  list.value = null;
  records.value = null;
  error.value = '';
  announcement.value = '';
  await load();
}
function onFilterChange(event: globalThis.Event) {
  void applyFilter((event.target as globalThis.HTMLSelectElement).value);
}
async function clearFilter() {
  await applyFilter('');
  await nextTick();
  filterSelect.value?.focus();
}

onMounted(() => {
  heading.value?.focus();
  void load();
});
onBeforeUnmount(() => {
  current = false;
});
</script>

<template>
  <section
    class="todo-page"
    :data-profile-color="!family && !creating ? me.color : undefined"
    :class="{ 'todo-page--form': creating, 'todo-page--personal': !family && !creating }"
  >
    <div class="todo-heading">
      <div class="min-w-0">
        <TodoIdentity v-if="!family && me" :member="me" />
        <h2 ref="heading" tabindex="-1" class="page-heading">{{ title }}</h2>
      </div>
      <button
        v-if="!creating"
        type="button"
        class="secondary inline-flex items-center gap-2"
        :disabled="loading || writing"
        @click="load"
      >
        <RefreshCw :size="17" aria-hidden="true" />
        {{ error ? (history ? copy.retry : messages.session.retry) : copy.refresh }}
      </button>
    </div>
    <nav
      v-if="!creating && hasCapability(membership.capabilities, Capability.todoHistory)"
      class="todo-views"
      :aria-label="copy.views"
    >
      <RouterLink :to="{ name: AppRouteName.childHome }">{{ copy.active }}</RouterLink>
      <RouterLink :to="{ name: AppRouteName.todoHistory }">{{ copy.history }}</RouterLink>
    </nav>
    <p
      v-if="!creating"
      role="status"
      class="status-region font-semibold"
      :class="{ 'sr-only': !announcement && !created }"
    >
      {{ announcement || (created ? copy.created : '') }}
    </p>
    <div v-if="error" ref="alert" role="alert" tabindex="-1" class="mb-4">
      <p class="text-danger">{{ error }}</p>
      <button v-if="creating" type="button" class="secondary mt-3" @click="load">
        {{ messages.session.retry }}
      </button>
    </div>
    <div v-if="!creating && labelOptions.length" class="todo-filters">
      <div class="min-w-0">
        <label for="todo-label-filter" class="font-semibold">{{ copy.filterLabel }}</label>
        <select
          id="todo-label-filter"
          ref="filterSelect"
          class="field"
          :value="selectedLabelId"
          :disabled="loading || writing"
          @change="onFilterChange"
        >
          <option value="">{{ copy.allLabels }}</option>
          <template v-if="usedLabels.length">
            <optgroup :label="copy.filterUsed">
              <option v-for="label in usedLabels" :key="label.labelId" :value="label.labelId">
                {{ label.displayName }}
              </option>
            </optgroup>
            <optgroup v-if="otherLabels.length" :label="copy.filterOther">
              <option v-for="label in otherLabels" :key="label.labelId" :value="label.labelId">
                {{ label.displayName }}
              </option>
            </optgroup>
          </template>
          <template v-else>
            <option v-for="label in otherLabels" :key="label.labelId" :value="label.labelId">
              {{ label.displayName }}
            </option>
          </template>
        </select>
      </div>
      <button
        v-if="selectedLabelId"
        type="button"
        class="secondary"
        :disabled="loading || writing"
        @click="clearFilter"
      >
        {{ copy.clearFilter }}
      </button>
    </div>
    <div v-if="!list && !assignees && !records" class="min-h-40">
      <p v-if="loading" role="status">
        {{ creating ? copy.loadingMembers : history ? copy.historyLoading : copy.loading }}
      </p>
      <RouterLink v-if="creating" :to="cancelTo" replace class="link inline-flex items-center">{{
        messages.familyManagement.cancel
      }}</RouterLink>
    </div>
    <TodoForm
      v-else-if="creating && assignees"
      :members="assignees"
      :cancel-to="cancelTo"
      @created="emit('created')"
      @unavailable="unavailable"
    />
    <TodoHistory
      v-else-if="records"
      :todos="records"
      :labels="labelOptions"
      :filtered="!!selectedLabelId"
      :family="family"
      :timezone="membership.household.timezone"
      :disabled="loading || writing"
      :refreshing="loading"
      @writing="writing = $event"
      @unavailable="unavailable"
      @reload="reload"
    />
    <ActiveTodos
      v-else-if="list"
      :list="list"
      :labels="labelOptions"
      :filtered="!!selectedLabelId"
      :family="family"
      :timezone="membership.household.timezone"
      :refreshing="loading"
      :writing="writing"
      @writing="writing = $event"
      @unavailable="unavailable"
      @reload="reload"
      @focus-heading="heading?.focus()"
    />
    <button v-if="!creating" type="button" class="secondary mt-6" @click="emit('signOut')">
      {{ messages.bootstrap.signOut }}
    </button>
  </section>
</template>
