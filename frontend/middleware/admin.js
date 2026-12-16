import { useAuthStore } from '~/stores/auth';
import { decodeJwtPayload } from '~/utils/jwt';

export default defineNuxtRouteMiddleware(() => {
  const authStore = useAuthStore();

  if (!authStore.role && authStore.accessToken) {
    const payload = decodeJwtPayload(authStore.accessToken);
    if (payload?.role) {
      authStore.role = payload.role;
    }
  }

  if (!authStore.isAdmin) {
    return navigateTo('/', { redirectCode: 302 });
  }
});
