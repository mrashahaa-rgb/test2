import { defineConfig, loadEnv } from 'vite';

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  // Load env file based on `mode` in the current working directory.
  // Set the third parameter to '' to load all env regardless of the `VITE_` prefix.
  const env = loadEnv(mode, process.cwd(), '');

  return {
    // Use relative base path to ensure assets load correctly on GitHub Pages
    // regardless of whether it's a project page or user page.
    base: './',
    define: {
      // Securely replace process.env.API_KEY with the environment variable.
      // Falls back to AHMAD, then to an empty string to prevent runtime errors if keys are missing.
      'process.env.API_KEY': JSON.stringify(env.API_KEY || env.AHMAD || ''),
    },
  };
});