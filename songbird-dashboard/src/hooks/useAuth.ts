/**
 * Authentication hooks
 *
 * Provides role detection and user group information.
 * Integrates with PostHog for user identification.
 */

import { useEffect } from 'react';
import { fetchAuthSession } from 'aws-amplify/auth';
import { useQuery } from '@tanstack/react-query';
import posthog from 'posthog-js';
import type { UserGroup } from '@/types';

const PRIVILEGED_GROUPS = new Set(['admin', 'sales', 'fieldengineering']);

/** Cognito group names are alphanumeric. Brackets and quotes are claim syntax. */
const GROUP_NAME = /^[a-z0-9_+-]+$/i;

function unquote(part: string): string {
  const text = part.trim();
  if (
    text.length >= 2 &&
    ((text.startsWith('"') && text.endsWith('"')) ||
      (text.startsWith("'") && text.endsWith("'")))
  ) {
    return text.slice(1, -1).trim();
  }
  return text;
}

/**
 * Normalize `cognito:groups` the same way as the devices lambda.
 *
 * The ID token usually carries a JSON array. A string claim may be one
 * group (`Viewer`), an API Gateway list (`[Viewer]`, `[Admin Viewer]`),
 * or comma-separated (`Viewer,Admin`).
 */
export function parseCognitoGroups(raw: unknown): string[] {
  if (raw == null) return [];
  if (Array.isArray(raw)) {
    const groups: string[] = [];
    for (const entry of raw) {
      groups.push(...parseCognitoGroups(entry));
    }
    return groups;
  }
  if (typeof raw !== 'string') return [];

  let text = raw.trim();
  if (!text) return [];
  if (text.startsWith('[') && text.endsWith(']')) {
    text = text.slice(1, -1).trim();
  }
  if (!text) return [];

  const parts = text.includes(',')
    ? text.split(',')
    : text.includes(' ')
      ? text.split(/\s+/)
      : [text];

  return parts.map((part) => unquote(part)).filter((part) => part.length > 0);
}

/**
 * Get user's groups from the current session
 */
async function getUserGroups(): Promise<UserGroup[]> {
  try {
    const session = await fetchAuthSession();
    const groups = session.tokens?.idToken?.payload['cognito:groups'];
    return parseCognitoGroups(groups) as UserGroup[];
  } catch {
    return [];
  }
}

/**
 * Shared TanStack Query hook for user groups — a single Cognito round-trip
 * is shared across all components that call any of the auth hooks simultaneously.
 */
function useUserGroupsQuery() {
  return useQuery({
    queryKey: ['authSession', 'groups'],
    queryFn: getUserGroups,
    staleTime: 5 * 60_000,
    retry: 1,
  });
}

/**
 * Viewer-only callers must not see who a device is assigned to.
 *
 * Matches the lambda helper: no groups, or every group is Viewer (any case).
 * A session that fails to load groups is treated as viewer-only. Tokens that
 * are not group names redact too. Admin, Sales, or FieldEngineering —
 * including combined with Viewer — are not viewer-only.
 */
export function isViewerOnlyRole(groups: readonly string[] | null | undefined): boolean {
  if (!groups || groups.length === 0) return true;

  const names = groups
    .filter((group): group is string => typeof group === 'string')
    .map((group) => group.trim())
    .filter((group) => group.length > 0);
  if (names.length === 0) return true;

  const lower = names.map((group) => group.toLowerCase());
  if (lower.some((group) => PRIVILEGED_GROUPS.has(group))) return false;
  if (lower.every((group) => group === 'viewer')) return true;
  if (lower.some((group) => !GROUP_NAME.test(group))) return true;
  return false;
}

/**
 * Hook to check if the current user is an admin
 */
export function useIsAdmin() {
  const { data: groups = [], isLoading } = useUserGroupsQuery();
  return { isAdmin: groups.includes('Admin'), isLoading };
}

/**
 * Hook for the least-privileged role. While groups are loading, `data`
 * defaults to [] so `isViewerOnly` is true until the session resolves.
 */
export function useIsViewerOnly() {
  const { data: groups = [], isLoading } = useUserGroupsQuery();
  return { isViewerOnly: isViewerOnlyRole(groups), isLoading };
}

/**
 * Hook to get the current user's groups
 */
export function useUserGroups() {
  const { data: groups = [], isLoading } = useUserGroupsQuery();
  return { groups, isLoading };
}

/**
 * Hook to check if the current user can send commands
 * Returns true for all roles except Viewer
 */
export function useCanSendCommands() {
  const { isViewerOnly, isLoading } = useIsViewerOnly();
  // Viewers can only view, not send commands
  return { canSend: !isViewerOnly, isLoading };
}

/**
 * Hook to get the current user's email
 */
export function useCurrentUserEmail() {
  const { data, isLoading } = useQuery({
    queryKey: ['authSession', 'email'],
    queryFn: async () => {
      const session = await fetchAuthSession();
      return (session.tokens?.idToken?.payload['email'] as string | undefined) ?? null;
    },
    staleTime: 5 * 60_000,
    retry: 1,
  });
  return { email: data ?? null, isLoading };
}

/**
 * Hook to check if the current user can unlock a device.
 * Returns true if user is an admin OR is the device owner (assigned_to matches).
 */
export function useCanUnlockDevice(assignedTo?: string) {
  const { isAdmin, isLoading: isAdminLoading } = useIsAdmin();
  const { email, isLoading: isEmailLoading } = useCurrentUserEmail();

  const isLoading = isAdminLoading || isEmailLoading;

  // Admin can unlock any device
  if (isAdmin) {
    return { canUnlock: true, isLoading };
  }

  // Device owner can unlock their own device
  if (email && assignedTo && email === assignedTo) {
    return { canUnlock: true, isLoading };
  }

  return { canUnlock: false, isLoading };
}

/**
 * Hook to identify the current user to PostHog for analytics.
 * Should be called once when the user is authenticated.
 */
export function usePostHogIdentify() {
  useEffect(() => {
    async function identifyUser() {
      try {
        const session = await fetchAuthSession();
        const payload = session.tokens?.idToken?.payload;

        if (!payload) return;

        const userId = payload['sub'] as string;
        const email = payload['email'] as string | undefined;
        const name = payload['name'] as string | undefined;
        const groups = payload['cognito:groups'];

        if (userId) {
          posthog.identify(userId, {
            email,
            name,
            group: Array.isArray(groups) ? groups[0] : groups,
            groups: Array.isArray(groups) ? groups : groups ? [groups] : [],
          });
        }
      } catch {
        // Silently fail - analytics shouldn't break the app
      }
    }

    identifyUser();
  }, []);
}
