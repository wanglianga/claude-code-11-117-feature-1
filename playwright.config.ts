import { defineConfig } from '@playwright/test';

/**
 * E2E：构建产物 + vite preview 起静态服务器，用本机 headless Chromium 运行。
 * 容器内浏览器缺少系统库时，通过 LD_LIBRARY_PATH 指向本地库目录（PW_LIBS 可覆盖）。
 * 若环境已通过 `npx playwright install chromium` 安装官方浏览器，则无需 PW_LIBS。
 */
const HEADLESS_SHELL = `${process.env.HOME}/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell`;
const libs = process.env.PW_LIBS;

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:4173',
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: 1,
    launchOptions: {
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-device-scale-factor=1'],
      ...(libs
        ? {
            executablePath: HEADLESS_SHELL,
            env: { ...process.env, LD_LIBRARY_PATH: libs } as Record<string, string>,
          }
        : {}),
    },
  },
  webServer: {
    command: 'npm run preview -- --port 4173 --strictPort',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
