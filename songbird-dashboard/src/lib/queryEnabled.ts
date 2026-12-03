/** Lets a caller keep a query idle without changing its cache key. */
export interface QueryEnabledOptions {
  enabled?: boolean;
}

/** `enabled: false` is an explicit hold. Omitting it leaves the query active when `ready`. */
export function isEnabled(ready: boolean, options?: QueryEnabledOptions): boolean {
  return ready && options?.enabled !== false;
}
