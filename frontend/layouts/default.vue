<template>
  <div class="container">
    <header class="app-header">
      <div>
        <h1>Student Management System</h1>
        <div v-if="authStore.username" class="user-badge">
          Signed in as <strong>{{ authStore.username }}</strong> ({{ authStore.role || 'USER' }})
          <ClientOnly>
            <span class="ws-badge" :class="wsBadgeClass">
              {{ wsBadgeText }}
            </span>
          </ClientOnly>
        </div>
        <nav class="nav-links">
          <NuxtLink to="/">Students</NuxtLink>
          <NuxtLink v-if="authStore.isAdmin" to="/audit">Audit Log</NuxtLink>
          <NuxtLink to="/profile">Profile</NuxtLink>
        </nav>
      </div>
      <button
        v-if="authStore.isAuthenticated"
        type="button"
        class="btn btn-danger btn-sm"
        @click="handleLogout"
      >
        Logout
      </button>
    </header>

    <main>
      <ClientOnly>
        <div v-if="realtime.liveNotifications.value.length > 0" class="live-notifications">
          <div
            v-for="item in realtime.liveNotifications.value"
            :key="item.id"
            class="live-toast"
            @click="realtime.dismissNotification(item.id)"
          >
            {{ item.text }}
          </div>
        </div>
      </ClientOnly>

      <slot />
    </main>
  </div>
</template>

<script setup>
import { useAuthStore } from '~/stores/auth';
import { useRealtime } from '~/composables/useRealtime';

const authStore = useAuthStore();
const realtime = useRealtime();

const wsBadgeText = computed(() => {
  if (realtime.status.value === 'connected') return 'WS: Connected';
  if (realtime.status.value === 'connecting') return 'WS: Reconnecting';
  return 'WS: Disconnected';
});

const wsBadgeClass = computed(() => {
  if (realtime.status.value === 'connected') return 'ws-connected';
  if (realtime.status.value === 'connecting') return 'ws-connecting';
  return 'ws-disconnected';
});

onMounted(() => {
  if (authStore.isAuthenticated) {
    realtime.connect();
  }
});

watch(
  () => authStore.isAuthenticated,
  (loggedIn) => {
    if (!import.meta.client) return;
    if (loggedIn) {
      realtime.connect();
    } else {
      realtime.disconnect();
    }
  }
);

async function handleLogout() {
  realtime.disconnect();
  await authStore.logout();
  clearNuxtData();
  await navigateTo('/login');
}
</script>
