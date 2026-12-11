import { useAuthStore } from '~/stores/auth';
import { createCsvRealtimeApi } from '~/utils/csvRealtimeClient';

function triggerBrowserDownload({ fileName, text }) {
  if (!import.meta.client) return;
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName || 'students.csv';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Nuxt 3 composable binding createCsvRealtimeApi to Pinia authStore, Nuxt caches,
 * and client-only Blob downloads. Strictly never touches WebSocket during SSR.
 *
 * Pass Friend's #4 useRealtime transport:
 *   { sendCommand, sendFrame, on, getBufferedAmount, isConnected }
 */
export function useCsvRealtime(realtimeTransport) {
  const authStore = useAuthStore();

  return createCsvRealtimeApi(realtimeTransport, {
    isClient: import.meta.client,
    downloadBlob: triggerBrowserDownload,
    async refreshAccessToken() {
      const data = await authStore.refresh();
      return data?.accessToken || authStore.accessToken;
    },
    async onStudentsChanged() {
      if (!import.meta.client) return;
      await refreshNuxtData('students-list');
    }
  });
}

export default useCsvRealtime;