import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dryShip, shipCalls, shipCallsIn } from '../src/ship-call.ts';

test('a command line runs ship behind every prefix that real calls use, and never inside a text', () => {
  for (const command of ['ship -m x --all', 'cd /w && ship -m x', 'A=1 B="c d" ship -m x', 'env A=1 ship -m x', 'env -u A B=2 ship -m x', 'timeout 300 ship -m x', 'timeout -k 5 300s ship -m x', 'nice ship -m x', 'nice -n 10 ship -m x', 'nice -5 ship -m x',
    'time ship -m x', 'nohup ship -m x > /tmp/l 2>&1 &', 'nohup nice -n 5 timeout 60 ship -m x', 'if ship -m x; then echo ok; fi', 'if ! ship -m x; then :; fi', '(cd /w && ship -m x)', '(ship)', 'bash -lc "ship -m x"', "bash -c 'cd /w && nice ship -m x'", 'bash -lc "ship -m \\"a b\\""', 'timeout 9 bash -lc "ship -m x"',
    '~/.local/bin/ship -m x', '$HOME/.local/bin/ship -m x', '/home/ubuntu/.local/bin/ship -m x', '"/home/u/.local/bin/ship" -m x', 'C:/Users/u/.local/bin/ship.exe -m x', 'out=$(ship -m x)', 'echo "$(ship --pr 7)"', 'ship -m x \\\n  --all', 'ship -m x | tail -4', 'node scripts/ship.mjs -m x', 'timeout 300 node --no-warnings ~/p/scripts/ship.mjs -m x'])
    assert.equal(shipCalls(command).length, 1, command);
  for (const command of ['git commit -m "x; ship y"', 'git commit -m "a\nship -m x"', "git commit -m 'x && ship -m y'", "echo '$(ship -m x)'", 'echo ship', 'echo "a" # ; ship -m x', 'cat > f <<\'EOF\'\nship -m x\nEOF', 'ship/install.sh', 'bash ship/install.sh --build', 'cat ship/prova.mjs', 'ls ship', 'cd ship', 'dentai-ship 195', 'ship-review x', 'cat scripts/ship.mjs', 'git log -- scripts/ship.mjs', 'rg ship src', 'bash -lc "echo ship"', 'membership'])
    assert.deepEqual(shipCalls(command), [], command);
  assert.equal(shipCalls('ship --dry-run -m x && ship -m x').filter(call => !dryShip(call)).length, 1);
  assert.deepEqual(shipCalls('bash -lc "ship --pr 7"')[0]!.args, ['--pr', '7']);
  assert.equal(shipCallsIn({ code: 'await tools.bash({ command: "cd /w && ship -m x" })' }).length, 1);
});
