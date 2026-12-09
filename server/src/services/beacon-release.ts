import { readFileSync } from 'node:fs';

const RELEASE_TAG = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function readPackageVersion(): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

const packageVersion = readPackageVersion();

/**
 * The Robin Admin release whose Beacon builds this server offers. Release images
 * carry their tag in ROBIN_ADMIN_RELEASE; images built from a commit carry the
 * commit instead, so they fall back to the last release, the package version.
 */
export function beaconReleaseVersion(env: NodeJS.ProcessEnv = process.env, version = packageVersion): string | null {
  const release = env.ROBIN_ADMIN_RELEASE?.trim();
  if (release && RELEASE_TAG.test(release)) return release;
  const fallback = version ? `v${version}` : undefined;
  return fallback && RELEASE_TAG.test(fallback) ? fallback : null;
}
