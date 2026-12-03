/**
 * Bump this when init-schema must re-run on existing clusters.
 * The analytics custom resource passes it as a property, so CloudFormation
 * treats a change as an update and invokes the init Lambda again.
 * The SQL itself is idempotent; the version is only the deploy trigger.
 */
export const ANALYTICS_SCHEMA_VERSION = 'm16-chat-session-login-1';
