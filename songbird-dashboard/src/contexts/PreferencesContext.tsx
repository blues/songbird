/**
 * Preferences Context
 *
 * Provides user display preferences throughout the app.
 */

import { ReactNode } from 'react';
import { useUserProfile } from '@/hooks/useUserProfile';
import { DEFAULT_PREFERENCES } from '@/config/preferences';
import { PreferencesContext } from '@/contexts/usePreferences';

export function PreferencesProvider({ children }: { children: ReactNode }) {
  const { data: profile, isLoading } = useUserProfile();

  const preferences = profile?.preferences || DEFAULT_PREFERENCES;

  return (
    <PreferencesContext.Provider value={{ preferences, isLoading }}>
      {children}
    </PreferencesContext.Provider>
  );
}
