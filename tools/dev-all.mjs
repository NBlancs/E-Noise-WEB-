import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const isWin = process.platform === 'win32';

const COLORS = {
  ml: '\x1b[35m',     // magenta
  server: '\x1b[36m', // cyan
  web: '\x1b[32m',    // green
  reset: '\x1b[0m',
};

function readEnvValue(filePath, key) {
  if (!fs.existsSync(filePath)) return undefined;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    if (k !== key) continue;
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    return val;
  }
  return undefined;
}

const venvPython = path.join(
  rootDir,
  'ml-service',
  '.venv',
  isWin ? 'Scripts' : 'bin',
  isWin ? 'python.exe' : 'python',
);

if (!fs.existsSync(venvPython)) {
  console.error(
    `[ml] Virtual environment Python not found at:\n  ${venvPython}\n` +
      'Create it first:\n' +
      '  cd ml-service && python -m venv .venv && .venv\\Scripts\\pip install -r requirements.txt',
  );
  process.exit(1);
}

for (const dir of ['server', 'capstone']) {
  if (!fs.existsSync(path.join(rootDir, dir, 'node_modules'))) {
    console.error(
      `[${dir}] Dependencies not installed (${dir}/node_modules missing).\n` +
        'Run "npm run install:all" from the repo root first.',
    );
    process.exit(1);
  }
}

const serverEnvPath = path.join(rootDir, 'server', '.env');
const mlApiKey = process.env.ML_API_KEY ?? readEnvValue(serverEnvPath, 'ML_API_KEY') ?? '';

const services = [
  {
    name: 'ml',
    cwd: path.join(rootDir, 'ml-service'),
    command: venvPython,
    args: ['-m', 'uvicorn', 'app:app', '--host', '127.0.0.1', '--port', '8001'],
    env: { ...process.env, ML_API_KEY: mlApiKey, PYTHONUNBUFFERED: '1' },
  },
  {
    name: 'server',
    cwd: path.join(rootDir, 'server'),
    command: isWin ? 'cmd.exe' : 'npm',
    args: isWin ? ['/d', '/s', '/c', 'npm run dev'] : ['run', 'dev'],
    env: { ...process.env },
  },
  {
    name: 'web',
    cwd: path.join(rootDir, 'capstone'),
    command: isWin ? 'cmd.exe' : 'npm',
    args: isWin ? ['/d', '/s', '/c', 'npm run dev'] : ['run', 'dev'],
    env: { ...process.env },
  },
];

console.log('Starting Project E-Noise local stack:');
console.log('  [web]    http://127.0.0.1:5173');
console.log('  [server] http://localhost:5000');
console.log('  [ml]     http://127.0.0.1:8001');
console.log('Press Ctrl+C to stop all services.\n');

const children = [];
let shuttingDown = false;

function pipeLines(stream, name, isErr) {
  if (!stream) return;
  const tag = `${COLORS[name]}[${name.padEnd(6)}]${COLORS.reset}`;
  const rl = readline.createInterface({ input: stream });
  rl.on('line', (line) => {
    const out = isErr ? process.stderr : process.stdout;
    out.write(`${tag} ${line}\n`);
  });
}

function killTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  if (isWin) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore if already exited
    }
  }
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\nStopping all local services...');
  for (const child of children) {
    killTree(child);
  }
  process.exit(exitCode);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

for (const svc of services) {
  const child = spawn(svc.command, svc.args, {
    cwd: svc.cwd,
    env: svc.env,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);

  pipeLines(child.stdout, svc.name, false);
  pipeLines(child.stderr, svc.name, true);

  child.on('error', (err) => {
    console.error(`[${svc.name}] Failed to start: ${err.message}`);
    shutdown(1);
  });

  child.on('exit', (code, signal) => {
    if (shuttingDown) return;
    console.error(
      `[${svc.name}] Exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`}).`,
    );
    shutdown(code || 1);
  });
}
