import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { readExecLog } from './exec-log.ts';
import type { HiddenRange, Memory } from './memory.ts';

export type UndoCommand = { action: 'undo' | 'redo'; arg: string; slack?: string; seq?: number };
export const slackMemoryKey = (channel: string, ts: string) => `slack:${channel}:${ts}`;

function undoConfirmation(memory: Memory, ranges: HiddenRange[], summary: string) {
  const calls = new Set<string>();
  for (const { from, to } of ranges) for (let i = from; i < to; i++) {
    const { kind, receipt } = memory.root[i];
    if (receipt && (kind === 'tool' || kind === 'echo')) calls.add(receipt);
  }
  const effects = calls.size ? readExecLog(memory.directory).filter(row => row.call && calls.has(row.call)).flatMap(row => row.effects ?? []) : [];
  return [`${summary} Use /redo para restaurar.`, ...(effects.length ? ['Isso já foi executado e não volta:',
    ...new Set(effects.map(e => `• ${e.label} — ${e.revert}`))] : [])].join('\n');
}

function formatUndoByMatch(memory: Memory, ranges: HiddenRange[] | undefined) {
  if (ranges === undefined) return 'Use /undo match <texto>, com pelo menos 3 caracteres.';
  if (!ranges.length) return 'Nenhuma mensagem visível contém esse texto.';
  const count = ranges.reduce((n, { from, to }) => n + to - from, 0);
  const messages = count === 1 ? 'mensagem ocultada' : 'mensagens ocultadas';
  const intervals = ranges.length === 1 ? 'intervalo' : 'intervalos';
  return undoConfirmation(memory, ranges, `${count} ${messages} da memória em ${ranges.length} ${intervals}.`);
}

function undoByMatch(memory: Memory, text: string, seq?: number) {
  return formatUndoByMatch(memory, memory.undoMatch(text, seq));
}

async function undoByMatchAsync(memory: Memory, text: string, seq?: number) {
  return formatUndoByMatch(memory, await memory.undoMatchAsync(text, seq));
}

export function registerMemoryUndo(pi: Pick<ExtensionAPI, 'registerCommand'>, current: () => Memory | undefined) {
  const use = ({ action, arg, slack, seq }: UndoCommand) => {
    const memory = current();
    if (!memory) return 'Aguarde o OptChat ficar livre com um perfil aberto e tente de novo.';
    try {
      if (memory.handledSlackCommand(seq)) return 'Esse comando já foi aplicado à memória.';
      if (action === 'redo') {
        if (arg.trim()) return 'Use /redo sem argumentos.';
        const restored = memory.redo(seq) !== undefined;
        return restored ? 'Último lote restaurado na memória.' : 'Não há lote oculto para restaurar.';
      }
      const input = arg.trim();
      const match = /^match(?:\s+([\s\S]*))?$/i.exec(input);
      if (match) return undoByMatch(memory, match[1] ?? '', seq);
      if (input && !/^\d+$/.test(input)) return 'Use /undo [N], com um número inteiro positivo.';
      const range = memory.undo(input ? Number(input) : 1, slack, seq);
      if (!range) return slack ? 'Essa mensagem não está visível no histórico do OptChat.' : 'Não há mensagens visíveis suficientes para desfazer.';
      return undoConfirmation(memory, [range], 'Mensagens ocultadas da memória.');
    } catch (error) { return error instanceof Error ? error.message : String(error); }
  };
  const useAsync = async ({ action, arg, slack, seq }: UndoCommand) => {
    const memory = current();
    if (!memory) return 'Aguarde o OptChat ficar livre com um perfil aberto e tente de novo.';
    try {
      if (memory.handledSlackCommand(seq)) return 'Esse comando já foi aplicado à memória.';
      if (action === 'redo') {
        if (arg.trim()) return 'Use /redo sem argumentos.';
        const restored = memory.redo(seq) !== undefined;
        return restored ? 'Último lote restaurado na memória.' : 'Não há lote oculto para restaurar.';
      }
      const input = arg.trim();
      const match = /^match(?:\s+([\s\S]*))?$/i.exec(input);
      if (match) return await undoByMatchAsync(memory, match[1] ?? '', seq);
      if (input && !/^\d+$/.test(input)) return 'Use /undo [N], com um número inteiro positivo.';
      const range = memory.undo(input ? Number(input) : 1, slack, seq);
      if (!range) return slack ? 'Essa mensagem não está visível no histórico do OptChat.' : 'Não há mensagens visíveis suficientes para desfazer.';
      return undoConfirmation(memory, [range], 'Mensagens ocultadas da memória.');
    } catch (error) { return error instanceof Error ? error.message : String(error); }
  };
  for (const action of ['undo', 'redo'] as const) pi.registerCommand(action, {
    description: action === 'undo' ? 'Hide the last exchange, N entries, or entries matching text (match <text>)' : 'Restore the last hidden batch to memory',
    handler: async (arg, ctx) => { ctx.ui.notify(await useAsync({ action, arg }), 'info'); },
  });
  return Object.assign(use, { async: useAsync });
}
