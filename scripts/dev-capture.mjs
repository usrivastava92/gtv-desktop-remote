import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const child = spawn(
  process.execPath,
  [fileURLToPath(new URL('../.yarn/releases/yarn-4.18.1.cjs', import.meta.url)), 'dev'],
  {
    stdio: 'inherit',
    env: { ...process.env, GTV_CAPTURE: '1' },
  }
);
child.on('error', (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.on('exit', (code) => {
  process.exitCode = code ?? 1;
});
