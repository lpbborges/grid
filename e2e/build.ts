import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { MOCK_BASE } from './support/mockServer.ts';
import { REPO_ROOT } from './support/swarm.ts';

function ensureDebugSidecar() {
  const pair =
    process.platform === 'win32'
      ? ['rqbit-x86_64-pc-windows-msvc.exe', 'rqbit.exe']
      : process.platform === 'linux' && process.arch === 'x64'
        ? ['rqbit-x86_64-unknown-linux-gnu', 'rqbit']
        : null;
  if (!pair) return;
  const src = path.join(REPO_ROOT, 'src-tauri', 'bin', pair[0]);
  const dest = path.join(REPO_ROOT, 'src-tauri', 'target', 'debug', pair[1]);
  if (existsSync(src) && !existsSync(dest)) {
    copyFileSync(src, dest);
  }
}

const result = spawnSync(
  'npx',
  ['tauri', 'build', '--debug', '--no-bundle', '--config', 'e2e/tauri.e2e.conf.json'],
  {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: process.argv.includes('--live')
      ? {
          ...process.env,
          // The live smoke waits on the <video> element too.
          VITE_GRID_NATIVE_PLAYER: process.env.VITE_GRID_NATIVE_PLAYER ?? 'off'
        }
      : {
          ...process.env,
          VITE_E2E_API_BASE: MOCK_BASE,
          // Keep the existing specs on the <video> element, including on
          // Windows, where playback would otherwise go to mpv, whose surface
          // WebDriver cannot see into. A dedicated spec covers the native path
          // with VITE_GRID_NATIVE_PLAYER=on.
          VITE_GRID_NATIVE_PLAYER: process.argv.includes('--native')
            ? 'on'
            : (process.env.VITE_GRID_NATIVE_PLAYER ?? 'off')
        }
  }
);
if ((result.status ?? 1) === 0) {
  ensureDebugSidecar();
}
process.exit(result.status ?? 1);
