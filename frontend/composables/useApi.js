import { useAuthStore } from '~/stores/auth';
import { getApiBaseUrl } from '~/utils/api';
import { isTokenExpired } from '~/utils/jwt';

export function useApi() {
  const config = useRuntimeConfig();
  const authStore = useAuthStore();

  function getHeaders(customHeaders = {}) {
    const headers = { ...customHeaders };
    if (authStore.accessToken) {
      headers.Authorization = `Bearer ${authStore.accessToken}`;
    }
    return headers;
  }

  async function sendRequest(path, options = {}, raw = false) {
    const url = `${getApiBaseUrl(config)}${path}`;
    const doFetch = raw ? $fetch.raw : $fetch;
    const isAuthEndpoint = path.startsWith('/auth/');

    authStore.syncCookies();

    if (!isAuthEndpoint && isTokenExpired(authStore.accessToken) && authStore.refreshToken) {
      try {
        await authStore.refresh();
      } catch (err) {
        authStore.clearSession();
        if (import.meta.client) await navigateTo('/login');
        throw err;
      }
    }

    try {
      return await doFetch(url, {
        ...options,
        headers: getHeaders(options.headers)
      });
    } catch (err) {
      const status = err?.statusCode || err?.status || err?.response?.status;

      if (status === 401 && !isAuthEndpoint) {
        if (authStore.refreshToken) {
          try {
            await authStore.refresh();
            return await doFetch(url, {
              ...options,
              headers: getHeaders(options.headers)
            });
          } catch (refreshErr) {
            authStore.clearSession();
            if (import.meta.client) await navigateTo('/login');
            throw refreshErr;
          }
        }

        authStore.clearSession();
        if (import.meta.client) await navigateTo('/login');
      }

      throw err;
    }
  }

  function apiFetch(path, options = {}) {
    return sendRequest(path, options, false);
  }

  function apiFetchRaw(path, options = {}) {
    return sendRequest(path, options, true);
  }

  return {
    apiFetch,
    apiFetchRaw
  };
}
