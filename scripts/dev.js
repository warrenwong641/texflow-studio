import { spawn } from 'child_process';

const server = spawn('node', ['server/index.js'], { stdio: 'inherit', env: { ...process.env, DEV_MODE: '1' } });
const client = spawn('npx', ['vite'], { stdio: 'inherit' });

function shutdown() {
  server.kill();
  client.kill();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
