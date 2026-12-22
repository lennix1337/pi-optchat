import { branchEvidenceMessages, evidenceText, questionHold, unbackedClaims } from './claim-check.ts';

type Hooks = { on(event: string, handler: (event: any, ctx: any) => unknown): unknown };
type Branch = Parameters<typeof branchEvidenceMessages>[0];

const SENDS = new Set(['slack_send', 'whatsapp_send']);
const HISTORY = 400;

/**
 * Refuses once a message to the operator whose claims ("no ar", "#12 mesclado", counts, SHAs) no tool output of the session shows,
 * and a `slack_send` that asks leave for free work (`questions` is shared with the final answer, so one question is held once).
 */
export function sendClaimGuard(questions = questionHold()) {
  const refused = new Set<string>();
  return {
    check(toolName: string, input: Record<string, unknown>, branch: () => Branch): string | undefined {
      if (!SENDS.has(toolName)) return undefined;
      const text = String(input?.text ?? '');
      if (!text || refused.has(text)) return undefined;
      const claims = unbackedClaims(text, evidenceText(branchEvidenceMessages(branch().slice(-HISTORY))));
      const asks = toolName === 'slack_send' ? questions.fresh(text) : [];
      if (!claims.length && !asks.length) return undefined;
      refused.add(text); questions.held(asks);
      const quoted = (items: string[]) => items.map(i => `"${i}"`).join(', ');
      return ['Não enviado:',
        claims.length && `a mensagem afirma ${quoted(claims)} sem saída de ferramenta que mostre isso nesta sessão. Faça agora a checagem (log, gh, curl, teste) e mande o resultado; "não verificado" só para o que depende de algo que só o operador tem, dizendo o quê.`,
        asks.length && `a mensagem pede licença para o que já é seu: ${quoted(asks)}. Faça agora e conte o que fez. Só depende dele: deploy em produção de cliente, gasto, preço, anúncio, mensagem a outras pessoas, credencial, force-push, apagar o que não volta e o que ele pediu para ver ou esperar antes.`,
        'Repetir o mesmo texto envia.'].filter(Boolean).join(' ');
    },
  };
}

export function registerSendClaimGuard(pi: Hooks, questions = questionHold()) {
  if (process.env.OPTCHAT_SEND_CLAIM === 'off') return;
  const guard = sendClaimGuard(questions);
  pi.on('tool_call', (event: { toolName: string; input: Record<string, unknown> }, ctx: { sessionManager: { getBranch(): Branch } }) => {
    const reason = guard.check(event.toolName, event.input, () => ctx.sessionManager.getBranch());
    return reason ? { block: true, reason } : undefined;
  });
}
