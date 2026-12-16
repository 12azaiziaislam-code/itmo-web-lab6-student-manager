<template>
  <div>
    <div
      v-if="studentStore.notification"
      :class="studentStore.notification.type === 'error' ? 'alert-error' : 'alert-success'"
      @click="studentStore.clearNotification()"
    >
      {{ studentStore.notification.message }}
    </div>

    <div v-if="error" class="alert-error">
      {{ getErrorMessage(error, 'Failed to load students') }}
    </div>

    <StudentFilters
      :initial="studentStore.filters"
      @search="onSearch"
      @reset="onReset"
    />

    <div class="toolbar">
      <button v-if="isAdmin" type="button" class="btn btn-success" @click="openAddModal">
        + Add New Student
      </button>
      <button type="button" class="btn btn-primary" @click="isCsvModalOpen = true">
        {{ isAdmin ? 'CSV Import / Export' : 'Export CSV' }}
      </button>
    </div>

    <div v-if="pending" class="card text-center" style="padding: 25px;">
      Loading students...
    </div>

    <div v-else class="table-responsive">
      <table>
        <thead>
          <tr>
            <th class="sortable" @click="toggleSort('isuId')">
              ISU ID {{ sortIndicator('isuId') }}
            </th>
            <th class="sortable" @click="toggleSort('fullName')">
              Full Name {{ sortIndicator('fullName') }}
            </th>
            <th class="sortable" @click="toggleSort('group')">
              Group {{ sortIndicator('group') }}
            </th>
            <th class="sortable" @click="toggleSort('dormitoryNumber')">
              Dormitory {{ sortIndicator('dormitoryNumber') }}
            </th>
            <th class="sortable" @click="toggleSort('room')">
              Room {{ sortIndicator('room') }}
            </th>
            <th class="sortable" @click="toggleSort('accommodationPeriod')">
              Accommodation {{ sortIndicator('accommodationPeriod') }}
            </th>
            <th>International</th>
            <th v-if="isAdmin">Actions</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="student in students"
            :key="student.isuId"
            class="clickable"
            @click="goToStudent(student.isuId)"
          >
            <td>{{ student.isuId }}</td>
            <td>
              <NuxtLink :to="`/students/${student.isuId}`" @click.stop>
                {{ student.fullName }}
              </NuxtLink>
            </td>
            <td>{{ student.group }}</td>
            <td>{{ student.dormitoryNumber }}</td>
            <td>{{ student.room }}</td>
            <td>{{ formatDate(student.accommodationPeriod) }}</td>
            <td>{{ student.isInternational ? 'Yes' : 'No' }}</td>
            <td v-if="isAdmin" class="actions-cell" @click.stop>
              <button
                type="button"
                class="btn btn-primary btn-sm"
                @click="openEditModal(student)"
              >
                Edit
              </button>
              <button
                type="button"
                class="btn btn-danger btn-sm"
                @click="openDeleteModal(student)"
              >
                Delete
              </button>
            </td>
          </tr>
          <tr v-if="students.length === 0">
            <td :colspan="isAdmin ? 8 : 7" class="text-center">
              No students found.
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <TablePagination
      :page="currentPage"
      :total-pages="totalPages"
      :total="totalCount"
      :limit="studentStore.filters.limit"
      :disabled="pending"
      @change-page="onChangePage"
      @change-limit="onChangeLimit"
    />

    <StudentModal
      :is-open="isStudentModalOpen"
      :student="selectedStudent"
      @close="closeStudentModal"
      @saved="onStudentSaved"
    />

    <ConfirmModal
      :is-open="isConfirmModalOpen"
      title="Delete Student"
      :message="`Are you sure you want to delete ${studentToDelete?.fullName} (${studentToDelete?.isuId})?`"
      confirm-text="Delete"
      :is-danger="true"
      :busy="isDeleting"
      @confirm="confirmDelete"
      @cancel="closeDeleteModal"
    />

    <CsvModal
      :is-open="isCsvModalOpen"
      :filters="studentStore.filters"
      @close="isCsvModalOpen = false"
    />
  </div>
</template>

<script setup>
import { useAuthStore } from '~/stores/auth';
import { useStudentStore } from '~/stores/students';
import { useApi } from '~/composables/useApi';
import { getErrorMessage } from '~/utils/errors';
import { formatDate } from '~/utils/format';

definePageMeta({
  middleware: 'auth'
});

const authStore = useAuthStore();
const studentStore = useStudentStore();
const { apiFetchRaw } = useApi();

const isAdmin = computed(() => authStore.isAdmin);

const cleanQuery = computed(() => {
  const q = {};
  for (const [key, val] of Object.entries(studentStore.filters)) {
    if (val !== '' && val !== null && val !== undefined) {
      q[key] = val;
    }
  }
  return q;
});

const { data, pending, error } = await useAsyncData(
  'students-list',
  async () => {
    const response = await apiFetchRaw('/students', {
      query: cleanQuery.value
    });

    const headerTotal = response.headers.get('x-total-count');
    const items = Array.isArray(response._data) ? response._data : [];
    const total = headerTotal !== null ? Number(headerTotal) : items.length;

    return { items, total };
  },
  {
    watch: [cleanQuery]
  }
);

if (error.value) {
  const statusCode = error.value?.statusCode || error.value?.status;
  if (statusCode === 401) {
    await navigateTo('/login');
  }
}

const students = computed(() => data.value?.items || []);
const totalCount = computed(() => data.value?.total || 0);

const currentPage = computed(() => {
  return Math.floor(studentStore.filters.offset / studentStore.filters.limit) + 1;
});

const totalPages = computed(() => {
  return Math.max(1, Math.ceil(totalCount.value / studentStore.filters.limit));
});

watch(
  () => data.value,
  (val) => {
    if (!pending.value && val && val.items.length === 0 && currentPage.value > 1) {
      studentStore.filters.offset = 0;
    }
  },
  { immediate: true }
);

function toggleSort(column) {
  if (studentStore.filters.sortBy === column) {
    studentStore.filters.order = studentStore.filters.order === 'asc' ? 'desc' : 'asc';
  } else {
    studentStore.filters.sortBy = column;
    studentStore.filters.order = 'asc';
  }
  studentStore.filters.offset = 0;
}

function sortIndicator(column) {
  if (studentStore.filters.sortBy !== column) return '';
  return studentStore.filters.order === 'asc' ? '▲' : '▼';
}

function onSearch(newValues) {
  Object.assign(studentStore.filters, newValues);
  studentStore.filters.offset = 0;
}

function onReset() {
  studentStore.resetFilters();
}

function onChangePage(newPage) {
  studentStore.filters.offset = (newPage - 1) * studentStore.filters.limit;
}

function onChangeLimit(newLimit) {
  studentStore.filters.limit = newLimit;
  studentStore.filters.offset = 0;
}

function goToStudent(isuId) {
  navigateTo(`/students/${isuId}`);
}

const isStudentModalOpen = ref(false);
const selectedStudent = ref(null);
const isCsvModalOpen = ref(false);

function openAddModal() {
  selectedStudent.value = null;
  isStudentModalOpen.value = true;
}

function openEditModal(student) {
  selectedStudent.value = { ...student };
  isStudentModalOpen.value = true;
}

function closeStudentModal() {
  isStudentModalOpen.value = false;
  selectedStudent.value = null;
}

function onStudentSaved() {
  closeStudentModal();
}

const isConfirmModalOpen = ref(false);
const studentToDelete = ref(null);
const isDeleting = ref(false);

function openDeleteModal(student) {
  studentToDelete.value = student;
  isConfirmModalOpen.value = true;
}

function closeDeleteModal() {
  if (isDeleting.value) return;
  isConfirmModalOpen.value = false;
  studentToDelete.value = null;
}

async function confirmDelete() {
  if (!studentToDelete.value) return;
  isDeleting.value = true;
  try {
    await studentStore.deleteStudent(studentToDelete.value.isuId);
    isConfirmModalOpen.value = false;
    studentToDelete.value = null;
  } catch (err) {
    studentStore.notify(getErrorMessage(err, 'Failed to delete student'), 'error');
  } finally {
    isDeleting.value = false;
  }
}
</script>