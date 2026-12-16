<template>
  <div>
    <h2>Audit Log</h2>

    <div class="filter-box">
      <div class="filter-inputs">
        <div class="filter-field">
          <label for="audit-action">Action</label>
          <select id="audit-action" v-model="actionFilter">
            <option value="">All</option>
            <option value="CREATED">CREATED</option>
            <option value="UPDATED">UPDATED</option>
            <option value="DELETED">DELETED</option>
          </select>
        </div>

        <div class="filter-field">
          <label for="audit-search">Search</label>
          <input
            id="audit-search"
            v-model="searchFilter"
            type="text"
            placeholder="ISU ID, name, actor, details..."
            @keyup.enter="applyFilters"
          />
        </div>
      </div>

      <div class="filter-buttons">
        <button type="button" class="btn btn-primary" :disabled="loading" @click="applyFilters">
          Search
        </button>
        <button type="button" class="btn btn-secondary" :disabled="loading" @click="resetFilters">
          Reset
        </button>
        <button type="button" class="btn btn-success" :disabled="loading" @click="loadAudit">
          Refresh
        </button>
      </div>
    </div>

    <div v-if="errorMsg" class="alert-error">
      {{ errorMsg }}
    </div>

    <div v-if="loading && items.length === 0" class="card text-center">
      Loading audit log...
    </div>

    <div v-else class="table-responsive">
      <table>
        <thead>
          <tr>
            <th>Time</th>
            <th>Action</th>
            <th>Actor</th>
            <th>ISU ID</th>
            <th>Student</th>
            <th>Details</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in items" :key="item.eventId">
            <td>{{ formatTimestamp(item.timestamp) }}</td>
            <td>
              <span class="action-badge" :class="`action-${item.action.toLowerCase()}`">
                {{ item.action }}
              </span>
            </td>
            <td>{{ item.actor }}</td>
            <td>
              <NuxtLink v-if="item.action !== 'DELETED'" :to="`/students/${item.isuId}`">
                {{ item.isuId }}
              </NuxtLink>
              <span v-else>{{ item.isuId }}</span>
            </td>
            <td>{{ item.fullName || '-' }}</td>
            <td>{{ item.details || '-' }}</td>
          </tr>
          <tr v-if="items.length === 0">
            <td colspan="6" class="text-center">No audit records yet.</td>
          </tr>
        </tbody>
      </table>
    </div>

    <TablePagination
      :page="page"
      :total-pages="totalPages"
      :total="total"
      :limit="limit"
      :disabled="loading"
      @change-page="onChangePage"
      @change-limit="onChangeLimit"
    />
  </div>
</template>

<script setup>
import { useRealtime } from '~/composables/useRealtime';

definePageMeta({
  middleware: ['auth', 'admin']
});

const realtime = useRealtime();

const items = ref([]);
const total = ref(0);
const loading = ref(false);
const errorMsg = ref('');

const actionFilter = ref('');
const searchFilter = ref('');
const limit = ref(20);
const offset = ref(0);

const page = computed(() => Math.floor(offset.value / limit.value) + 1);
const totalPages = computed(() => Math.max(1, Math.ceil(total.value / limit.value)));

function formatTimestamp(ts) {
  if (!ts) return '-';
  const dt = new Date(ts);
  if (Number.isNaN(dt.getTime())) return ts;
  return dt.toLocaleString();
}

function matchesCurrentFilters(record) {
  if (actionFilter.value && record.action.toUpperCase() !== actionFilter.value) {
    return false;
  }
  const q = searchFilter.value.trim().toLowerCase();
  if (q) {
    const hay = `${record.isuId} ${record.fullName} ${record.actor} ${record.action} ${record.details}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

async function loadAudit() {
  if (!import.meta.client) return;
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await realtime.sendCommand('audit.list', {
      action: actionFilter.value,
      search: searchFilter.value.trim(),
      limit: limit.value,
      offset: offset.value
    });
    items.value = Array.isArray(res?.items) ? res.items : [];
    total.value = Number(res?.total ?? items.value.length);
  } catch (err) {
    errorMsg.value = err?.message || 'Failed to load audit log';
  } finally {
    loading.value = false;
  }
}

function applyFilters() {
  offset.value = 0;
  loadAudit();
}

function resetFilters() {
  actionFilter.value = '';
  searchFilter.value = '';
  offset.value = 0;
  loadAudit();
}

function onChangePage(newPage) {
  offset.value = (newPage - 1) * limit.value;
  loadAudit();
}

function onChangeLimit(newLimit) {
  limit.value = newLimit;
  offset.value = 0;
  loadAudit();
}

let unsubEvent = null;

onMounted(() => {
  loadAudit();
  unsubEvent = realtime.on('student.event', (record) => {
    if (!record || !record.eventId) return;
    if (!matchesCurrentFilters(record)) return;
    if (items.value.some((e) => e.eventId === record.eventId)) return;

    total.value += 1;
    if (offset.value === 0) {
      items.value = [record, ...items.value].slice(0, limit.value);
    }
  });
});

onUnmounted(() => {
  if (unsubEvent) unsubEvent();
});
</script>
