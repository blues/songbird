/** Built-in Notehub project used when config and env both omit a UID. */
export const DEFAULT_NOTEHUB_PROJECT_UID =
  'app:b5b8fc4a-d8ca-4bd8-84ad-39563006635d';

type NotehubProjectConfig = {
  notehubProjectUID?: string | null;
};

type NotehubProjectEnv = {
  VITE_NOTEHUB_PROJECT_UID?: string | null;
};

/**
 * Resolve the Notehub project UID.
 * A non-empty config value wins, then a non-empty env value, then the default.
 * Empty strings are treated as unset.
 */
export function resolveNotehubProjectUID(
  config: NotehubProjectConfig | null | undefined,
  env: NotehubProjectEnv | null | undefined,
): string {
  return (
    config?.notehubProjectUID ||
    env?.VITE_NOTEHUB_PROJECT_UID ||
    DEFAULT_NOTEHUB_PROJECT_UID
  );
}
