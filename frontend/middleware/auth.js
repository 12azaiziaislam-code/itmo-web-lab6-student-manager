import { useAuthStore } from '~/stores/auth';
import { decodeJwtPayload, isTokenExpired } from '~/utils/jwt';

export default defineNuxtRouteMiddleware(async () => {
  const authStore = useAuthStore();

  authStore.syncCookies();

  const hasValidAccess = Boolean(authStore.accessToken) && !isTokenExpired(authStore.accessToken);

  if (!hasValidAccess) {
    if (!authStore.refreshToken) {
      authStore.clearSession();
      return navigateTo('/login', { redirectCode: 302 });
    }

    try {
      await authStore.refresh();
    } catch {
      authStore.clearSession();
      return navigateTo('/login', { redirectCode: 302 });
    }
  }

  if (!authStore.role && authStore.accessToken) {
    const payload = decodeJwtPayload(authStore.accessToken);
    if (payload?.role) {
      authStore.role = payload.role;
    }
  }
});
