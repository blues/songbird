/**
 * Largest `limit` the alerts and devices list Lambdas will honor.
 *
 * Both handlers use `parseIntParam(limit, 100, 500)`. Omitting `limit` returns
 * 100 rows. Each handler runs one Query or Scan and returns no cursor.
 * `active_count` is the unacknowledged alerts in that same page, not a table
 * total. 500 is the cap a client can ask for.
 */
export const API_LIST_LIMIT_MAX = 500;
