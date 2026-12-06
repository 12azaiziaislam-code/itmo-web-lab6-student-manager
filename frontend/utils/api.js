export function getApiBaseUrl(config = useRuntimeConfig()) {
  if (import.meta.server) {
    return config.apiInternalBase || 'http://localhost:8080/api';
  }
  return config.public?.apiBase || '/api';
}
