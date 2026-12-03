import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

// Playwright sets VITE_E2E_AUTH=1. The aliases below apply only to `vite dev`
// (command serve, mode development). `vite build` and `vite preview` never
// install them, so a production bundle keeps real Amplify and Mapbox.
export default defineConfig(({ command, mode }) => {
  const e2eAuth =
    command === 'serve' &&
    mode !== 'production' &&
    process.env.VITE_E2E_AUTH === '1';

  const alias: { find: string | RegExp; replacement: string }[] = [
    { find: '@', replacement: path.resolve(__dirname, './src') },
  ];

  if (e2eAuth) {
    alias.push(
      {
        find: /^aws-amplify\/auth$/,
        replacement: path.resolve(__dirname, './src/e2e/amplifyAuthStub.ts'),
      },
      {
        find: /^react-map-gl$/,
        replacement: path.resolve(__dirname, './src/e2e/reactMapGlStub.tsx'),
      },
    );
  }

  return {
    plugins: [react()],
    resolve: { alias },
    server: {
      port: 3000,
      ...(e2eAuth ? { host: '127.0.0.1' as const, strictPort: true } : {}),
    },
    build: {
      outDir: 'dist',
      sourcemap: true,
    },
  };
});
