<template>
  <BaseModal :is-open="isOpen" :closable="!busy" @close="handleClose">
    <h3>{{ isAdmin ? 'CSV Export & Import' : 'Export Students to CSV' }}</h3>

    <div v-if="isAdmin" class="modal-tabs">
      <button
        type="button"
        class="tab-btn"
        :class="{ active: activeTab === 'export' }"
        :disabled="busy"
        @click="activeTab = 'export'"
      >
        Export CSV
      </button>
      <button
        type="button"
        class="tab-btn"
        :class="{ active: activeTab === 'import' }"
        :disabled="busy"
        @click="activeTab = 'import'"
      >
        Import CSV
      </button>
    </div>

    <div v-if="errorMsg" class="alert-error">
      {{ errorMsg }}
    </div>

    <div v-if="successMsg" class="alert-success">
      {{ successMsg }}
    </div>

    <div v-if="activeTab === 'export'">
      <div class="form-group checkbox-group">
        <label>
          <input v-model="useCurrentFilters" type="checkbox" :disabled="busy" />
          Apply current table filters
        </label>
      </div>

      <p v-if="exporting" class="csv-status">
        Receiving CSV chunks... Rows received: <strong>{{ exportRows }}</strong>
      </p>

      <div class="modal-buttons">
        <button type="button" class="btn btn-primary" :disabled="busy" @click="startExport">
          {{ exporting ? 'Exporting...' : 'Download CSV' }}
        </button>
        <button type="button" class="btn btn-secondary" :disabled="busy" @click="handleClose">
          Close
        </button>
      </div>
    </div>

    <div v-else-if="isAdmin">
      <div class="form-group">
        <label for="csv-file">CSV File (max 5 MB)</label>
        <input
          id="csv-file"
          type="file"
          accept=".csv,text/csv"
          :disabled="busy"
          @change="onFileChange"
        />
      </div>

      <div class="form-group">
        <label for="csv-conflict-mode">Conflict Handling</label>
        <select id="csv-conflict-mode" v-model="conflictMode" :disabled="busy">
          <option value="skip">Skip existing conflicts</option>
          <option value="overwrite">Overwrite existing records</option>
        </select>
      </div>

      <div v-if="importing" class="csv-progress">
        <div class="csv-status">
          {{ importStatusText }}
        </div>
        <div class="progress-bar">
          <div class="progress-fill" :style="{ width: `${progressPercent}%` }"></div>
        </div>
      </div>

      <div v-if="importReport" class="csv-report">
        <strong>Import Summary</strong>
        <p>
          Total: {{ importReport.summary.totalRows }} |
          Created: {{ importReport.summary.created }} |
          Updated: {{ importReport.summary.updated }} |
          Unchanged: {{ importReport.summary.unchanged }} |
          Skipped: {{ importReport.summary.skipped }} |
          Errors: {{ importReport.summary.errorsCount }}
        </p>

        <div v-if="importReport.conflicts.length > 0" class="report-section">
          <strong>Conflicts ({{ importReport.conflicts.length }}):</strong>
          <ul class="report-list">
            <li v-for="(c, idx) in importReport.conflicts.slice(0, 20)" :key="`c-${idx}`">
              Line {{ c.lineNumber }} ({{ c.isuId }}): {{ c.reason }}
            </li>
          </ul>
        </div>

        <div v-if="importReport.errors.length > 0" class="report-section">
          <strong>Errors ({{ importReport.errors.length }}):</strong>
          <ul class="report-list">
            <li v-for="(e, idx) in importReport.errors.slice(0, 20)" :key="`e-${idx}`">
              Line {{ e.lineNumber }} ({{ e.isuId || 'N/A' }}): {{ e.message }}
            </li>
          </ul>
        </div>
      </div>

      <div class="modal-buttons">
        <button
          type="button"
          class="btn btn-success"
          :disabled="busy || !selectedFile"
          @click="startImport"
        >
          {{ importing ? 'Importing...' : 'Upload & Import' }}
        </button>
        <button type="button" class="btn btn-secondary" :disabled="busy" @click="handleClose">
          Close
        </button>
      </div>
    </div>
  </BaseModal>
</template>

<script setup>
import { useAuthStore } from '~/stores/auth';
import { useRealtime } from '~/composables/useRealtime';

const CHUNK_BYTES = 16 * 1024;
const MAX_FILE_BYTES = 5 * 1024 * 1024;

const props = defineProps({
  isOpen: { type: Boolean, default: false },
  filters: { type: Object, default: () => ({}) }
});

const emit = defineEmits(['close']);

const authStore = useAuthStore();
const realtime = useRealtime();

const isAdmin = computed(() => authStore.isAdmin);
const activeTab = ref('export');
const useCurrentFilters = ref(false);

const exporting = ref(false);
const exportRows = ref(0);

const selectedFile = ref(null);
const conflictMode = ref('skip');
const importing = ref(false);
const importProcessed = ref(0);
const importTotal = ref(0);
const uploadProgress = ref(0);
const importReport = ref(null);

const errorMsg = ref('');
const successMsg = ref('');

const busy = computed(() => exporting.value || importing.value);

const progressPercent = computed(() => {
  if (importTotal.value > 0) {
    return Math.min(100, Math.round((importProcessed.value / importTotal.value) * 100));
  }
  return uploadProgress.value;
});

const importStatusText = computed(() => {
  if (importTotal.value > 0) {
    return `Processing rows: ${importProcessed.value} / ${importTotal.value} (${progressPercent.value}%)`;
  }
  return `Uploading CSV: ${uploadProgress.value}%`;
});

let activeJobId = null;
let exportChunks = [];
let unsubs = [];

function clearListeners() {
  for (const unsub of unsubs) {
    if (typeof unsub === 'function') unsub();
  }
  unsubs = [];
}

function resetState() {
  clearListeners();
  activeJobId = null;
  exportChunks = [];
  exporting.value = false;
  exportRows.value = 0;
  importing.value = false;
  importProcessed.value = 0;
  importTotal.value = 0;
  uploadProgress.value = 0;
  importReport.value = null;
  errorMsg.value = '';
  successMsg.value = '';
}

watch(
  () => props.isOpen,
  (open) => {
    if (open) {
      resetState();
      activeTab.value = 'export';
      selectedFile.value = null;
    } else {
      clearListeners();
    }
  }
);

function handleClose() {
  if (busy.value) return;
  clearListeners();
  emit('close');
}

function downloadCsv(csvText) {
  if (!import.meta.client) return;
  const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'students.csv';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function startExport() {
  if (!import.meta.client || busy.value) return;
  clearListeners();
  errorMsg.value = '';
  successMsg.value = '';
  exportRows.value = 0;
  exportChunks = [];
  exporting.value = true;

  unsubs.push(
    realtime.on('csv.export.started', (payload) => {
      if (!activeJobId && payload?.jobId) {
        activeJobId = payload.jobId;
      }
    })
  );

  unsubs.push(
    realtime.on('csv.export.chunk', (payload) => {
      if (!activeJobId || payload?.jobId !== activeJobId) return;
      exportChunks.push({ seq: payload.seq, data: payload.data });
      exportRows.value = payload.rowsSent ?? exportRows.value;
    })
  );

  unsubs.push(
    realtime.on('csv.export.done', (payload) => {
      if (!activeJobId || payload?.jobId !== activeJobId) return;
      exportChunks.sort((a, b) => a.seq - b.seq);
      const csvText = exportChunks.map((c) => c.data).join('');
      downloadCsv(csvText);
      exporting.value = false;
      activeJobId = null;
      clearListeners();
      successMsg.value = `Exported ${payload.totalRows} student(s) to students.csv`;
    })
  );

  unsubs.push(
    realtime.on('error', (payload) => {
      if (activeJobId && payload?.jobId === activeJobId) {
        exporting.value = false;
        activeJobId = null;
        clearListeners();
        errorMsg.value = payload.message || 'CSV export failed';
      }
    })
  );

  try {
    const started = await realtime.sendCommand('csv.export.start', {
      filters: useCurrentFilters.value ? props.filters : {}
    });
    activeJobId = started.jobId;
  } catch (err) {
    exporting.value = false;
    activeJobId = null;
    clearListeners();
    errorMsg.value = err?.message || 'Failed to start export';
  }
}

function onFileChange(event) {
  const file = event.target?.files?.[0] || null;
  selectedFile.value = file;
  importReport.value = null;
  errorMsg.value = '';
  successMsg.value = '';
}

async function waitForBufferDrain() {
  while (realtime.getBufferedAmount() > 64 * 1024) {
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function startImport() {
  if (!import.meta.client || !isAdmin.value || !selectedFile.value || busy.value) return;

  const file = selectedFile.value;
  if (file.size > MAX_FILE_BYTES) {
    errorMsg.value = 'File exceeds 5 MB limit';
    return;
  }

  clearListeners();
  errorMsg.value = '';
  successMsg.value = '';
  importReport.value = null;
  importProcessed.value = 0;
  importTotal.value = 0;
  uploadProgress.value = 0;
  importing.value = true;

  unsubs.push(
    realtime.on('csv.import.progress', (payload) => {
      if (!activeJobId || payload?.jobId !== activeJobId) return;
      importProcessed.value = payload.processed ?? 0;
      importTotal.value = payload.total ?? 0;
    })
  );

  unsubs.push(
    realtime.on('csv.import.done', async (payload) => {
      if (!activeJobId || payload?.jobId !== activeJobId) return;
      importing.value = false;
      activeJobId = null;
      clearListeners();
      importReport.value = {
        summary: payload.summary,
        conflicts: payload.conflicts || [],
        errors: payload.errors || []
      };
      successMsg.value = 'CSV import completed';
      clearNuxtData((key) => key.startsWith('student-'));
      await refreshNuxtData('students-list');
    })
  );

  unsubs.push(
    realtime.on('error', (payload) => {
      if (activeJobId && payload?.jobId === activeJobId) {
        importing.value = false;
        activeJobId = null;
        clearListeners();
        errorMsg.value = payload.message || 'CSV import failed';
      }
    })
  );

  try {
    const started = await realtime.sendCommand('csv.import.begin', {
      fileSize: file.size,
      conflictMode: conflictMode.value
    });
    activeJobId = started.jobId;

    const decoder = new TextDecoder('utf-8');
    let offset = 0;
    let seq = 0;

    if (file.size === 0) {
      await realtime.sendCommand('csv.import.chunk', {
        jobId: activeJobId,
        seq: 0,
        data: '',
        eof: true
      });
      uploadProgress.value = 100;
      return;
    }

    while (offset < file.size) {
      const end = Math.min(offset + CHUNK_BYTES, file.size);
      const eof = end >= file.size;
      const buf = await file.slice(offset, end).arrayBuffer();
      const text = decoder.decode(new Uint8Array(buf), { stream: !eof });

      await waitForBufferDrain();
      await realtime.sendCommand('csv.import.chunk', {
        jobId: activeJobId,
        seq,
        data: text,
        eof
      });

      seq += 1;
      offset = end;
      uploadProgress.value = Math.round((offset / file.size) * 100);
    }
  } catch (err) {
    importing.value = false;
    activeJobId = null;
    clearListeners();
    errorMsg.value = err?.message || 'Failed to upload CSV';
  }
}

watch(
  () => realtime.status.value,
  (newStatus) => {
    if (busy.value && newStatus !== 'connected') {
      exporting.value = false;
      importing.value = false;
      activeJobId = null;
      clearListeners();
      errorMsg.value = 'WebSocket connection lost. Please try again.';
    }
  }
);

onUnmounted(() => {
  clearListeners();
});
</script>
