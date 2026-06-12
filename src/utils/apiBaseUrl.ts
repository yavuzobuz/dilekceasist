const trimTrailingSlashes = (value: string): string => value.replace(/\/+$/g, '');

export const getConfiguredApiBaseUrl = (): string => {
    const env = (import.meta as any)?.env || {};
    const rawValue = env.VITE_API_BASE_URL || env.VITE_BACKEND_URL || '';
    return trimTrailingSlashes(String(rawValue || '').trim());
};

export const resolveApiBaseUrl = (override?: string): string => {
    const rawValue = override || getConfiguredApiBaseUrl();
    return trimTrailingSlashes(String(rawValue || '').trim());
};

export const buildApiUrl = (path: string, override?: string): string => {
    const baseUrl = resolveApiBaseUrl(override);
    const normalizedPath = String(path || '').startsWith('/') ? String(path || '') : `/${path}`;
    return `${baseUrl}${normalizedPath}`;
};
