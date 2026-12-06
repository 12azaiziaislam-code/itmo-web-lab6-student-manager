import { useAuthStore } from '~/stores/auth';
import { isTokenExpired } from '~/utils/jwt';

export default defineNuxtRouteMiddleware(async () => {
  const authStore = useAuthStore();

  authStore.syncCookies();

  if (authStore.accessToken && !isTokenExpired(authStore.accessToken)) {
    return navigateTo('/', { redirectCode: 302 });
  }

  if (authStore.refreshToken) {
    try {
      await authStore.refresh();
      return navigateTo('/', { redirectCode: 302 });
    } catch {
      authStore.clearSession();
    }
  }
});
