import { createContext, useContext } from 'react';
import { DEFAULT_PREFERENCES } from '@/config/preferences';
import type { DisplayPreferences } from '@/types';

export interface PreferencesContextValue {
  preferences: DisplayPreferences;
  isLoading: boolean;
}

export const PreferencesContext = createContext<PreferencesContextValue>({
  preferences: DEFAULT_PREFERENCES,
  isLoading: true,
});

export function usePreferences() {
  return useContext(PreferencesContext);
}
