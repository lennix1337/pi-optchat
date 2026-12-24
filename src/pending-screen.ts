/** What the operator can do to a commitment on the Pendências screen. The assistant service queues it, the chat session applies it. */
export const SCREEN_ACTIONS = ['responder', 'feito', 'retirar', 'voltar'] as const;
export type ScreenAction = typeof SCREEN_ACTIONS[number];
export type ScreenTap = { action: ScreenAction; id: string; text: string };
export const COMMITMENT_ID = /^c_[0-9a-f]{6}$/;

export const screenLine = ({ action, id, text }: ScreenTap) => `pendencia ${action} ${id} ${text}`.trim();
export function screenTap(line: string): ScreenTap | undefined {
  const [, action, id, text = ''] = /^pendencia (\w+) (c_[0-9a-f]{6})(?: ([^]*))?$/.exec(line) ?? [];
  const known = SCREEN_ACTIONS.find(a => a === action);
  return known && id ? { action: known, id, text } : undefined;
}
