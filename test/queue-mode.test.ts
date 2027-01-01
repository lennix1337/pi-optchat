import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deliveryModeOf,
  invalidQueueConfig,
  parseQueueMode,
  queueSurfaceLabel,
  resolveQueueMode,
  withQueueSurfaceMode,
  type QueueMode,
  type QueueSurface,
} from '../src/queue-mode.ts';
import { defaults, loadConfig, saveConfig } from '../src/profiles.ts';

test('queue-mode helpers parse modes, map to Pi deliverAs, and resolve per-surface defaults and overrides', () => {
  assert.equal(parseQueueMode('steer'), 'steer');
  assert.equal(parseQueueMode('STEER'), 'steer');
  assert.equal(parseQueueMode('followup'), 'followup');
  assert.equal(parseQueueMode('follow-up'), 'followup');
  assert.equal(parseQueueMode('Follow-Up'), 'followup');
  assert.equal(parseQueueMode('collect'), undefined);
  assert.equal(parseQueueMode('interrupt'), undefined);
  assert.equal(parseQueueMode(''), undefined);

  assert.equal(deliveryModeOf('steer'), 'steer');
  assert.equal(deliveryModeOf('followup'), 'followUp');

  assert.equal(resolveQueueMode('slack-dm'), 'steer');
  assert.equal(resolveQueueMode('slack-channel'), 'steer');
  assert.equal(resolveQueueMode('whatsapp'), 'steer');

  const cfg = { default: 'steer' as const, slackDm: 'followup' as const, whatsapp: 'followup' as const };
  assert.equal(resolveQueueMode('slack-dm', cfg), 'followup');
  assert.equal(resolveQueueMode('slack-channel', cfg), 'steer');
  assert.equal(resolveQueueMode('whatsapp', cfg), 'followup');

  const overrides = new Map<QueueSurface, QueueMode>([['slack-channel', 'followup'], ['slack-dm', 'steer']]);
  assert.equal(resolveQueueMode('slack-dm', cfg, overrides), 'steer');
  assert.equal(resolveQueueMode('slack-channel', cfg, overrides), 'followup');
  assert.equal(resolveQueueMode('whatsapp', cfg, overrides), 'followup');

  assert.deepEqual(withQueueSurfaceMode(undefined, 'slack-dm', 'followup'), { slackDm: 'followup' });
  assert.deepEqual(withQueueSurfaceMode({ slackDm: 'followup' }, 'slack-channel', 'steer'), { slackDm: 'followup', slackChannel: 'steer' });
  assert.deepEqual(withQueueSurfaceMode({ default: 'steer' }, 'whatsapp', 'followup'), { default: 'steer', whatsapp: 'followup' });

  assert.equal(queueSurfaceLabel('slack-dm'), 'DM do Slack');
  assert.equal(queueSurfaceLabel('slack-channel'), 'canais do Slack');
  assert.equal(queueSurfaceLabel('whatsapp'), 'WhatsApp');
});

test('invalidQueueConfig and loadConfig validate profile queue configuration', t => {
  assert.equal(invalidQueueConfig(undefined), undefined);
  assert.equal(invalidQueueConfig({ default: 'steer', slackDm: 'followup', slackChannel: 'steer', whatsapp: 'followup' }), undefined);
  assert.match(invalidQueueConfig('followup') ?? '', /must be an object/);
  assert.match(invalidQueueConfig([]) ?? '', /must be an object/);
  assert.match(invalidQueueConfig({ unknown: 'steer' }) ?? '', /not a supported queue config key/);
  assert.match(invalidQueueConfig({ slackDm: 'collect' }) ?? '', /must be "steer" or "followup"/);

  const dir = mkdtempSync(join(tmpdir(), 'queue-profile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  saveConfig(dir, {
    ...defaults,
    queue: { default: 'steer', slackDm: 'followup', slackChannel: 'steer', whatsapp: 'followup' },
  });
  const loaded = loadConfig(dir);
  assert.deepEqual(loaded.queue, { default: 'steer', slackDm: 'followup', slackChannel: 'steer', whatsapp: 'followup' });

  writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...defaults, queue: { slackDm: 'interrupt' } }));
  assert.throws(() => loadConfig(dir), /queue\.slackDm must be "steer" or "followup"/);
});
