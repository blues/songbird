/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_MAPBOX_TOKEN: string;
  readonly VITE_NOTEHUB_PROJECT_UID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
