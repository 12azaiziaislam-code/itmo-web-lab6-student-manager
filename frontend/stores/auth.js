import { defineStore } from 'pinia';
import { getApiBaseUrl } from '~/utils/api';

export const useAuthStore = defineStore('auth', () => {
  const config = useRuntimeConfig();

  const cookieOptions = {
    sameSite: 'lax',
    path: '/',
    maxAge: 60 * 60 * 24 * 7
  };

  const accessToken = useCookie('accessToken', cookieOptions);
  const refreshToken = useCookie('refreshToken', cookieOptions);
  const username = useCookie('username', cookieOptions);
  const role = useCookie('role', cookieOptions);

  const isAuthenticated = computed(() => Boolean(accessToken.value || refreshToken.value));
  const isAdmin = computed(() => role.value === 'ADMIN');

  function syncCookies() {
    if (import.meta.client) {
      refreshCookie('accessToken');
      refreshCookie('refreshToken');
      refreshCookie('username');
      refreshCookie('role');
    }
  }

  function setSession(data) {
    accessToken.value = data.accessToken;
    refreshToken.value = data.refreshToken;
    username.value = data.username;
    role.value = data.role;
  }

  function clearSession() {
    accessToken.value = null;
    refreshToken.value = null;
    username.value = null;
    role.value = null;
  }

  async function login(credentials) {
    const data = await $fetch(`${getApiBaseUrl(config)}/auth/login`, {
      method: 'POST',
      body: credentials
    });
    setSession(data);
    return data;
  }

  async function register(payload) {
    const data = await $fetch(`${getApiBaseUrl(config)}/auth/register`, {
      method: 'POST',
      body: payload
    });
    setSession(data);
    return data;
  }

  async function refresh() {
    syncCookies();

    if (!refreshToken.value) {
      clearSession();
      throw new Error('No refresh token available');
    }

    try {
      const data = await $fetch(`${getApiBaseUrl(config)}/auth/refresh`, {
        method: 'POST',
        body: { refreshToken: refreshToken.value }
      });
      setSession(data);
      return data;
    } catch (err) {
      clearSession();
      throw err;
    }
  }

  async function logout() {
    const currentRefresh = refreshToken.value;
    try {
      if (currentRefresh) {
        await $fetch(`${getApiBaseUrl(config)}/auth/logout`, {
          method: 'POST',
          body: { refreshToken: currentRefresh }
        });
      }
    } catch {
    } finally {
      clearSession();
    }
  }

  return {
    accessToken,
    refreshToken,
    username,
    role,
    isAuthenticated,
    isAdmin,
    syncCookies,
    setSession,
    clearSession,
    login,
    register,
    refresh,
    logout
  };
});

export default useAuthStore;
