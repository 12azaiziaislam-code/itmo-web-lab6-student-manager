import { useAuthStore } from '~/stores/auth';
import { isTokenExpired } from '~/utils/jwt';

const BACKOFF_MS = [1000, 2000, 5000];

let socket = null;
let shouldReconnect = false;
let reconnectTimer = null;
let reconnectAttempt = 0;
let refreshTimer = null;
let reqCounter = 0;
let notifCounter = 0;
let lastSentToken = '';
let tokenWatchStarted = false;

const status = ref('disconnected');
const liveNotifications = ref([]);
const listeners = new Map();
const pendingRequests = new Map();
const openWaiters = new Set();

function resolveOpenWaiters(ok) {
  for (const waiter of openWaiters) {
    waiter(ok);
  }
  openWaiters.clear();
}

function rejectPendingRequests(message) {
  for (const [, entry] of pendingRequests.entries()) {
    clearTimeout(entry.timer);
    entry.reject(new Error(message));
  }
  pendingRequests.clear();
}

function emitMessage(type, payload) {
  const set = listeners.get(type);
  if (!set) return;
  for (const handler of set) {
    try {
      handler(payload);
    } catch {
    }
  }
}

function dismissNotification(id) {
  liveNotifications.value = liveNotifications.value.filter((item) => item.id !== id);
}

function pushNotification(record) {
  const id = ++notifCounter;
  const namePart = record.fullName ? ` (${record.fullName})` : '';
  const text = `${record.action}: Student ${record.isuId}${namePart} by ${record.actor || 'system'}`;
  const item = {
    id,
    text,
    action: record.action,
    timestamp: record.timestamp
  };

  liveNotifications.value = [item, ...liveNotifications.value].slice(0, 5);

  setTimeout(() => {
    dismissNotification(id);
  }, 5000);
}

function scheduleStudentsRefresh(record) {
  if (record?.isuId) {
    const route = useRoute();
    if (route.path === `/students/${record.isuId}`) {
      if (record.action === 'UPDATED') {
        refreshNuxtData(`student-${record.isuId}`);
      } else if (record.action === 'DELETED') {
        navigateTo('/');
      }
    } else {
      clearNuxtData(`student-${record.isuId}`);
    }
  }
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshNuxtData('students-list');
  }, 300);
}

export function useRealtime() {
  const authStore = useAuthStore();

  function send(type, payload = {}, requestId = null) {
    if (!import.meta.client || !socket || socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    socket.send(JSON.stringify({ type, requestId, payload }));
    return true;
  }

  function waitForOpen(timeoutMs = 5000) {
    if (!import.meta.client) {
      return Promise.reject(new Error('WebSocket is client-only'));
    }
    if (socket && socket.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }
    connect();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        openWaiters.delete(onDone);
        reject(new Error('WebSocket connection timed out'));
      }, timeoutMs);

      const onDone = (ok) => {
        clearTimeout(timer);
        openWaiters.delete(onDone);
        if (ok) resolve();
        else reject(new Error('WebSocket failed to connect'));
      };

      openWaiters.add(onDone);
    });
  }

  async function sendCommand(type, payload = {}, timeoutMs = 15000) {
    if (!import.meta.client) {
      throw new Error('WebSocket is client-only');
    }

    if (!socket || socket.readyState !== WebSocket.OPEN) {
      await waitForOpen(5000);
    }

    const requestId = `req-${++reqCounter}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRequests.delete(requestId);
        reject(new Error(`Request timed out: ${type}`));
      }, timeoutMs);

      pendingRequests.set(requestId, { resolve, reject, timer });
      const ok = send(type, payload, requestId);
      if (!ok) {
        clearTimeout(timer);
        pendingRequests.delete(requestId);
        reject(new Error('WebSocket is not connected'));
      }
    });
  }

  function on(type, handler) {
    if (!listeners.has(type)) {
      listeners.set(type, new Set());
    }
    listeners.get(type).add(handler);
    return () => {
      listeners.get(type)?.delete(handler);
    };
  }

  function getBufferedAmount() {
    if (!import.meta.client || !socket) return 0;
    return socket.bufferedAmount || 0;
  }

  async function scheduleReconnect() {
    if (!import.meta.client || !shouldReconnect || !authStore.isAuthenticated) {
      status.value = 'disconnected';
      return;
    }

    clearTimeout(reconnectTimer);
    status.value = 'connecting';
    const delay = BACKOFF_MS[Math.min(reconnectAttempt, BACKOFF_MS.length - 1)];
    reconnectAttempt += 1;

    reconnectTimer = setTimeout(async () => {
      if (!shouldReconnect || !authStore.isAuthenticated) {
        status.value = 'disconnected';
        return;
      }

      authStore.syncCookies();
      if ((!authStore.accessToken || isTokenExpired(authStore.accessToken)) && authStore.refreshToken) {
        try {
          await authStore.refresh();
        } catch {
          status.value = 'disconnected';
          return;
        }
      }

      connect();
    }, delay);
  }

  function connect() {
    if (!import.meta.client) return;

    authStore.syncCookies();
    if (!authStore.isAuthenticated || !authStore.accessToken) {
      return;
    }

    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      return;
    }

    shouldReconnect = true;
    clearTimeout(reconnectTimer);
    status.value = 'connecting';

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const token = authStore.accessToken;
    const url = `${protocol}//${window.location.host}/ws?token=${encodeURIComponent(token)}`;
    lastSentToken = token;

    const ws = new WebSocket(url);
    socket = ws;

    ws.onopen = () => {
      if (socket !== ws) return;
      status.value = 'connected';
      reconnectAttempt = 0;
      resolveOpenWaiters(true);
    };

    ws.onmessage = (event) => {
      if (socket !== ws) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.requestId && pendingRequests.has(msg.requestId)) {
        const entry = pendingRequests.get(msg.requestId);
        pendingRequests.delete(msg.requestId);
        clearTimeout(entry.timer);
        if (msg.type === 'error') {
          const err = new Error(msg.payload?.message || 'WebSocket error');
          err.code = msg.payload?.code;
          entry.reject(err);
        } else {
          entry.resolve(msg.payload);
        }
      }

      if (msg.type === 'student.event' && msg.payload) {
        if (authStore.isAdmin) {
          pushNotification(msg.payload);
        }
        scheduleStudentsRefresh(msg.payload);
      }

      emitMessage(msg.type, msg.payload);
    };

    ws.onerror = () => {
    };

    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      resolveOpenWaiters(false);
      rejectPendingRequests('WebSocket disconnected');

      if (shouldReconnect && authStore.isAuthenticated) {
        scheduleReconnect();
      } else {
        status.value = 'disconnected';
      }
    };
  }

  function disconnect() {
    if (!import.meta.client) return;
    shouldReconnect = false;
    clearTimeout(reconnectTimer);
    clearTimeout(refreshTimer);
    reconnectAttempt = 0;
    lastSentToken = '';
    resolveOpenWaiters(false);
    rejectPendingRequests('Disconnected');

    if (socket) {
      const current = socket;
      socket = null;
      try {
        current.close();
      } catch {
      }
    }

    status.value = 'disconnected';
    liveNotifications.value = [];
  }

  if (import.meta.client && !tokenWatchStarted) {
    tokenWatchStarted = true;
    const scope = effectScope(true);
    scope.run(() => {
      watch(
        () => authStore.accessToken,
        (newToken) => {
          if (!newToken || newToken === lastSentToken) return;
          if (socket && socket.readyState === WebSocket.OPEN) {
            lastSentToken = newToken;
            sendCommand('auth.update', { token: newToken }).catch(() => {});
          }
        }
      );
    });
  }

  return {
    status,
    liveNotifications,
    connect,
    disconnect,
    send,
    sendCommand,
    on,
    dismissNotification,
    getBufferedAmount
  };
}
