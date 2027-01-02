import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { admitComputerProfile, browserTextRequest, openBrowserText, runBrowserSession, type BrowserCleanupFailure } from '../src/computer/effects.ts';
import { browserReadRequest, openBrowserRead } from '../src/computer/browser-egress.ts';
import type { Computer, ComputerManager, ExecResult } from '../src/computer/manager.ts';
import { createGateway } from '../src/policy/gateway.ts';
import { base } from './computer-support.ts';
import { withDir } from './runtime-support.ts';

function stubComputer(profileId = 'p'): Computer {
  return {
    id: 'comp-1',
    profileId,
    label: 'browser',
    container: 'optchat-comp-1',
    image: 'optchat-computer-browser:1',
    state: 'running',
    owner: 'test-owner',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function stubManager(
  computer: Computer,
  execImpl: (id: string, argv: readonly string[], options?: { destination?: string; timeoutMs?: number }) => Promise<ExecResult>,
  admitImpl?: (id: string, destination?: string) => void,
): ComputerManager {
  return {
    admit(id: string, destination?: string) {
      if (admitImpl) admitImpl(id, destination);
      else if (id !== computer.id || (destination !== undefined && destination !== computer.container)) throw new Error('computer_destination_mismatch');
    },
    get(id: string) {
      if (id !== computer.id) throw new Error('computer_not_found');
      return computer;
    },
    exec: execImpl,
  } as unknown as ComputerManager;
}

test('admitComputerProfile enforces container admission and profile binding', () => {
  const computer = stubComputer('p');
  const admitted: Array<[string, string | undefined]> = [];
  const computers = stubManager(computer, async () => ({ code: 0, stdout: '', stderr: '', truncated: false }), (id, destination) => {
    admitted.push([id, destination]);
  });

  admitComputerProfile(computers, 'p', computer.id, computer.container);
  assert.deepEqual(admitted, [[computer.id, computer.container]]);
  assert.throws(() => admitComputerProfile(computers, 'other', computer.id, computer.container), /computer_profile_mismatch/);
});

test('runBrowserSession runs lifecycle hooks, passes extraArgs and timeout, and maps open/snapshot/truncation errors', async () => {
  const computer = stubComputer('p');
  const calls: Array<{ argv: readonly string[]; destination?: string; timeoutMs?: number }> = [];
  const order: string[] = [];

  const computers = stubManager(computer, async (_id, argv, options) => {
    calls.push({ argv, destination: options?.destination, timeoutMs: options?.timeoutMs });
    const command = argv[argv.length - 1] === 'https://example.com/' ? 'open' : argv[argv.length - 1];
    order.push(`exec:${command}`);
    return { code: 0, stdout: command === 'snapshot' ? 'snapshot-body' : '', stderr: '', truncated: false };
  });

  const output = await runBrowserSession(computers, {
    prefix: 'public',
    account: computer.id,
    destination: computer.container,
    url: 'https://example.com/',
    extraArgs: ['--args', '--no-sandbox'],
    beforeOpen: () => { order.push('beforeOpen'); },
    afterSnapshot: () => { order.push('afterSnapshot'); },
    afterClose: () => { order.push('afterClose'); },
  });

  assert.equal(output, 'snapshot-body');
  assert.deepEqual(order, ['beforeOpen', 'exec:open', 'exec:snapshot', 'afterSnapshot', 'exec:close', 'afterClose']);
  assert.equal(calls.length, 3);
  const sessionId = calls[0]!.argv[2]!;
  assert.match(sessionId, /^public-/);
  assert.deepEqual(calls[0]!.argv, ['agent-browser', '--session', sessionId, '--args', '--no-sandbox', 'open', 'https://example.com/']);
  assert.deepEqual(calls[1]!.argv, ['agent-browser', '--session', sessionId, '--args', '--no-sandbox', 'snapshot']);
  assert.deepEqual(calls[2]!.argv, ['agent-browser', '--session', sessionId, '--args', '--no-sandbox', 'close']);
  for (const call of calls) {
    assert.equal(call.destination, computer.container);
    assert.equal(call.timeoutMs, 60_000);
  }

  const openFail = stubManager(computer, async (_id, argv) => ({
    code: argv.includes('open') ? 1 : 0,
    stdout: '',
    stderr: '',
    truncated: false,
  }));
  await assert.rejects(
    runBrowserSession(openFail, { prefix: 'artifact', account: computer.id, destination: computer.container, url: 'data:text/html,hi' }),
    /computer_browser_open_failed/,
  );

  const truncatedSnapshot = stubManager(computer, async (_id, argv) => ({
    code: 0,
    stdout: 'partial',
    stderr: '',
    truncated: argv.includes('snapshot'),
  }));
  await assert.rejects(
    runBrowserSession(truncatedSnapshot, { prefix: 'artifact', account: computer.id, destination: computer.container, url: 'data:text/html,hi' }),
    /computer_browser_snapshot_failed/,
  );
});

test('runBrowserSession runs afterClose after close failure, preserves first cleanupReason, and falls back to egress_cleanup_failed', async () => {
  const computer = stubComputer('p');
  let afterCloseRan = false;
  let recorded: BrowserCleanupFailure | undefined;

  const closeFail = stubManager(computer, async (_id, argv) => ({
    code: argv.includes('close') ? 1 : 0,
    stdout: 'ok',
    stderr: '',
    truncated: false,
  }));

  await assert.rejects(
    runBrowserSession(closeFail, {
      prefix: 'public',
      account: computer.id,
      destination: computer.container,
      url: 'https://example.com/',
      afterClose: () => {
        afterCloseRan = true;
        throw new Error('egress_relay_exit_failed');
      },
      onCleanupFailure: failure => { recorded = failure; },
    }),
    (error: any) => {
      assert.equal(error.message, 'computer_browser_cleanup_failed');
      assert.match(error.sessionId, /^public-/);
      assert.equal(error.container, computer.container);
      assert.equal(error.cleanupReason, 'computer_browser_close_failed');
      return true;
    },
  );
  assert.equal(afterCloseRan, true);
  assert.equal(recorded?.cleanupReason, 'computer_browser_close_failed');

  const closeOk = stubManager(computer, async () => ({ code: 0, stdout: 'ok', stderr: '', truncated: false }));
  await assert.rejects(
    runBrowserSession(closeOk, {
      prefix: 'public',
      account: computer.id,
      destination: computer.container,
      url: 'https://example.com/',
      afterClose: () => { throw 'non-error'; },
    }),
    (error: any) => {
      assert.equal(error.message, 'computer_browser_cleanup_failed');
      assert.equal(error.cleanupReason, 'egress_cleanup_failed');
      return true;
    },
  );
});

test('openBrowserText wraps close failure across gateway.dispatch and preserves uncertain status', () => withDir('browser-session-', async dir => {
  const computer = stubComputer('p');
  const gateway = createGateway({
    databasePath: join(dir, 'gateway.db'),
    profileId: 'p',
    operatorAuthority: {},
    policy: () => 'allow',
    inspect: () => ({ decision: 'allow', reasons: [] }),
  });
  try {
    const computers = stubManager(computer, async (_id, argv) => ({
      code: argv.includes('close') ? 1 : 0,
      stdout: argv.includes('snapshot') ? 'rendered text' : '',
      stderr: '',
      truncated: false,
    }));

    const mismatched = { ...browserTextRequest(base(), computer, 'hello'), profileId: 'other' };
    await assert.rejects(openBrowserText(gateway, computers, mismatched), /computer_profile_mismatch/);
    assert.equal(gateway.status(mismatched.operationId), 'absent');

    const failed = browserTextRequest(base(), computer, 'hello');
    await assert.rejects(openBrowserText(gateway, computers, failed), (error: any) => {
      assert.equal(error.message, 'computer_browser_cleanup_failed');
      assert.match(error.sessionId, /^artifact-/);
      assert.equal(error.container, computer.container);
      assert.equal(error.cleanupReason, 'computer_browser_close_failed');
      assert.equal(error.cause?.message, 'effect_uncertain');
      return true;
    });
    assert.equal(gateway.status(failed.operationId), 'uncertain');
  } finally {
    gateway.close();
  }
}));

test('openBrowserRead enforces profile admission before dispatch and attaches browserReason on sink failure', () => withDir('browser-egress-session-', async dir => {
  const computer = stubComputer('p');
  const gateway = createGateway({
    databasePath: join(dir, 'gateway.db'),
    profileId: 'p',
    operatorAuthority: {},
    policy: () => 'allow',
    inspect: () => ({ decision: 'allow', reasons: [] }),
  });
  try {
    const computers = stubManager(computer, async () => ({ code: 0, stdout: '', stderr: '', truncated: false }));
    const req = browserReadRequest(base(), computer, { url: 'https://example.com/', origins: ['https://example.com'] });

    const mismatched = { ...req, profileId: 'other' };
    await assert.rejects(openBrowserRead(gateway, computers, mismatched), /computer_profile_mismatch/);
    assert.equal(gateway.status(mismatched.operationId), 'absent');

    const invalidPayload = { ...req, operationId: 'op-invalid-action', action: 'browser_text' };
    await assert.rejects(openBrowserRead(gateway, computers, invalidPayload), (error: any) => {
      assert.equal(error.message, 'effect_uncertain');
      assert.equal(error.browserReason, 'invalid_request');
      return true;
    });
    assert.equal(gateway.status(invalidPayload.operationId), 'uncertain');
  } finally {
    gateway.close();
  }
}));
