/**
 * Startbefehle als Teilzeichenketten für den einfachen Bash-Hook (src/adapters/claude.js), der daraus
 * Bash-Globs baut. Der Mod liest Befehle genauer, siehe commands.js.
 */
export const DEV_SERVER_STARTS = [
  'npm run dev',
  'pnpm dev',
  'pnpm run dev',
  'yarn dev',
  'bun dev',
  'bun run dev',
  'npx vite',
  'next dev',
  'uvicorn ',
  'http.server',
  'npx serve',
  'docker compose up'
]
