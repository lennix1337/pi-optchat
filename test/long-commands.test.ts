import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandSegments, runsForever } from '../src/long-commands.ts';

test('a command is split by pipes, lists and newlines into simple commands', () => {
  assert.deepEqual(commandSegments('cd repo && npm  test | tail -2\nls "a b" ; echo x'), [['cd', 'repo'], ['npm', 'test'], ['tail', '-2'], ['ls', 'a b'], ['echo', 'x']]);
});

test('a server, a watcher or a tunnel does not end by itself; a suite, a build or a render does', () => {
  for (const command of ['npm run dev', 'cd app && npm start', 'pnpm dev', 'npm --prefix app run start:prod > dev.log 2>&1', 'npm run test:watch', 'npx vite', 'npx next dev -p 3001', 'npx wrangler dev', 'PORT=3000 node server.mjs',
    'npx tsc -w', 'node --test --watch', 'cargo watch -x test', 'python -m http.server 8000', 'docker compose up', 'docker compose logs -f web', 'tail -f /tmp/x.log', 'cloudflared tunnel --url http://localhost:3000', 'ssh -N -L 5432:db:5432 host',
    'exec xvfb-run -a -s "-screen 0 1366x900x24" /opt/chrome --user-data-dir=/p --remote-debugging-port=9445', 'bash -lc "npm run dev"', 'rtk npm run dev', 'pkill -f "next dev"; npm run dev', 'npx kill-port 3000 && npm run dev', 'taskkill //F //PID 123; npm run dev', 'bash -lc "pkill -f vite; npm run dev"'])
    assert.equal(runsForever(command), true, command);
  for (const command of ['npm test', 'npm run build', 'npm run build:dev', 'npm run test:server', 'npm install serve', 'npx vite build', 'npx playwright test', 'npx remotion render', 'node render.mjs', 'gh run watch 40194703121 --exit-status', 'gh pr checks 685 --watch',
    'docker compose up -d', 'timeout 60 npm run dev', 'npm run dev & PID=$!; sleep 5; npm test; kill $PID', 'pkill -f vite; npm run dev & sleep 5; npm test; kill %1', 'trap "kill 0" EXIT; npm run dev & npx playwright test', 'vite --version', 'grep -rn "npm run dev" docs', 'git commit -m "start the server"', 'cd server && npm test', 'rg dev src && npm test', 'node scripts/watch-ci.mjs 12', 'node test/server.test.mjs', 'python tests/test_server.py', 'until [ -f done ]; do sleep 1; done'])
    assert.equal(runsForever(command), false, command);
});
