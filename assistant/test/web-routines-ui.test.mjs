import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildScheduleFromForm,
  formatNextRun,
  formatPauseReason,
  formatRoutineState,
  formatRunStatus,
  formatSchedule,
  scheduleTimeZone,
  slugifyRoutineId,
} from '../web/src/routines.js';

test('formatSchedule and scheduleTimeZone format daily, weekly, interval, and event schedules clearly', () => {
  assert.equal(formatSchedule({ kind: 'daily', at: '09:00', timeZone: 'America/Sao_Paulo' }), 'Diária às 09:00');
  assert.equal(scheduleTimeZone({ kind: 'daily', at: '09:00', timeZone: 'America/Sao_Paulo' }), 'America/Sao_Paulo');

  assert.equal(formatSchedule({ kind: 'weekly', days: [1, 3, 5], at: '14:30', timeZone: 'UTC' }), 'Semanal (Seg, Qua, Sex) às 14:30');
  assert.equal(scheduleTimeZone({ kind: 'weekly', days: [1, 3, 5], at: '14:30', timeZone: 'UTC' }), 'UTC');

  assert.equal(formatSchedule({ kind: 'interval', minutes: 15, anchor: 0 }), 'A cada 15 min');
  assert.equal(formatSchedule({ kind: 'interval', minutes: 60, anchor: 0 }), 'A cada 1 hora');
  assert.equal(formatSchedule({ kind: 'interval', minutes: 120, anchor: 0 }), 'A cada 2 horas');
  assert.equal(scheduleTimeZone({ kind: 'interval', minutes: 15, anchor: 0 }), 'UTC');

  assert.equal(formatSchedule({ kind: 'event', source: 'github' }), 'Evento: github');
  assert.equal(scheduleTimeZone({ kind: 'event', source: 'github' }), 'Sob demanda (evento)');
});

test('routine state, pause reason, run status, next run, and id slug formatting handle all variants', () => {
  assert.equal(formatRoutineState('active'), 'Ativa');
  assert.equal(formatRoutineState('paused'), 'Pausada');
  assert.equal(formatPauseReason('not_activated'), 'não ativada');
  assert.equal(formatPauseReason('consecutive_failures'), 'falhas consecutivas');
  assert.equal(formatRunStatus('done'), 'Concluída');
  assert.equal(formatRunStatus('failed'), 'Falhou');
  assert.equal(formatRunStatus('skipped_overlap'), 'Ignorada (sobreposição)');

  assert.equal(formatNextRun({ state: 'paused', nextRunAt: null, schedule: { kind: 'daily', at: '09:00', timeZone: 'UTC' } }), 'Pausada');
  assert.equal(formatNextRun({ state: 'active', nextRunAt: null, schedule: { kind: 'event', source: 'github' } }), 'Aguardando evento');
  assert.equal(formatNextRun({ state: 'active', nextRunAt: Date.UTC(2026, 9, 29, 9, 0, 0), schedule: { kind: 'daily', at: '09:00', timeZone: 'UTC' } }), '29/10/2026 09:00');

  assert.equal(slugifyRoutineId('Revisão da Manhã!'), 'revisao-da-manha');
  assert.equal(slugifyRoutineId('  Checar_fila:v1  '), 'checar_fila:v1');
});

test('buildScheduleFromForm validates daily, weekly, interval, and event inputs', () => {
  const fixedNow = () => 1_700_000_000_000;
  assert.deepEqual(buildScheduleFromForm({ kind: 'daily', at: '08:15', timeZone: 'UTC' }), {
    ok: true,
    schedule: { kind: 'daily', at: '08:15', timeZone: 'UTC' },
  });
  assert.deepEqual(buildScheduleFromForm({ kind: 'weekly', at: '10:00', timeZone: 'America/Sao_Paulo', days: [5, 1, 1] }), {
    ok: true,
    schedule: { kind: 'weekly', days: [1, 5], at: '10:00', timeZone: 'America/Sao_Paulo' },
  });
  assert.deepEqual(buildScheduleFromForm({ kind: 'interval', minutes: '45', now: fixedNow }), {
    ok: true,
    schedule: { kind: 'interval', minutes: 45, anchor: 1_700_000_000_000 },
  });
  assert.deepEqual(buildScheduleFromForm({ kind: 'event', source: 'github_hooks' }), {
    ok: true,
    schedule: { kind: 'event', source: 'github_hooks' },
  });

  assert.equal(buildScheduleFromForm({ kind: 'daily', at: '25:00', timeZone: 'UTC' }).ok, false);
  assert.equal(buildScheduleFromForm({ kind: 'daily', at: '09:00', timeZone: 'Invalid/Zone' }).ok, false);
  assert.equal(buildScheduleFromForm({ kind: 'weekly', at: '09:00', timeZone: 'UTC', days: [] }).ok, false);
  assert.equal(buildScheduleFromForm({ kind: 'interval', minutes: '0', now: fixedNow }).ok, false);
  assert.equal(buildScheduleFromForm({ kind: 'event', source: 'BAD SOURCE!' }).ok, false);
});
