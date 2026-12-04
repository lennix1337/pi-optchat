import type { ToolUse } from './ripwire-first-guard.ts';

type Hooks = { on(event: string, handler: (event: any, ctx: any) => unknown): unknown };

const PRESENTS = /(?:\bseguem?\s+(?:as?|os?)\s+(?:imagens?|fotos?|prints?|capturas?|arquivos?|pdfs?)\b|\bem\s+anexo\b|\banexei\b|\banexad[oa]s?\b|\bcomparativo\s+pronto\b|\b(?:imagens?|fotos?|prints?)\s+abaixo\b|\battached\b)/iu;

/** A Slack post whose text hands over images or files while `files` is empty: the operator gets words about pictures he cannot see. */
export function promisesAttachment(call: ToolUse): boolean {
  if (call.name !== 'slack_send') return false;
  const files = call.arguments?.files;
  if (Array.isArray(files) && files.length > 0) return false;
  return PRESENTS.test(String(call.arguments?.text ?? ''));
}

const REFUSAL = 'Não enviado: o texto apresenta imagens ou arquivos, mas `files` está vazio. Passe os caminhos absolutos em `files`; se não há anexo, repita a mesma chamada.';

/** Refuses such a post once per identical call. */
export function attachmentGuard() {
  const refused = new Set<string>();
  return {
    check(call: ToolUse): string | undefined {
      if (!promisesAttachment(call)) return undefined;
      const key = JSON.stringify(call.arguments);
      if (refused.has(key)) return undefined;
      refused.add(key);
      return REFUSAL;
    },
  };
}

export function registerAttachmentGuard(pi: Hooks) {
  if (process.env.OPTCHAT_ATTACHMENT_GUARD === 'off') return;
  const guard = attachmentGuard();
  pi.on('tool_call', (event: { toolName: string; input: Record<string, unknown> }) => {
    const reason = guard.check({ name: event.toolName, arguments: event.input });
    return reason ? { block: true, reason } : undefined;
  });
}
