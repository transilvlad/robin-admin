export function normalizeBasePath(basePath = '/'): string {
  const normalized = basePath.trim();
  if (!normalized.startsWith('/')) {
    throw new Error('Base path must start with "/"');
  }
  return normalized.endsWith('/') ? normalized : `${normalized}/`;
}

/** The absolute URL of the app, including its base path, without a trailing slash. */
export function appUrl(origin: string, basePath: string): string {
  return new URL(normalizeBasePath(basePath), origin).href.replace(/\/$/, '');
}

export function prefixAppPath(path: string, basePath: string): string {
  if (!path.startsWith('/')) {
    return path;
  }
  return `${normalizeBasePath(basePath).replace(/\/$/, '')}${path}`;
}
