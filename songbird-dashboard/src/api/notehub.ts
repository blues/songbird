/**
 * Notehub API
 *
 * Notehub connection status and fleet information.
 */

import { apiGet } from './client';
import type { NotehubStatus, NotehubFleet } from '@/types';

export async function getNotehubStatus(): Promise<NotehubStatus> {
  return apiGet<NotehubStatus>('/v1/notehub/status');
}

export interface NotehubFleetsResponse {
  fleets: NotehubFleet[];
}

export async function getNotehubFleets(): Promise<NotehubFleet[]> {
  const response = await apiGet<NotehubFleetsResponse>('/v1/notehub/fleets');
  return response.fleets;
}
