# Verificação local (`local-verify`)

Quando o GitHub Actions não inicia os jobs (billing), o guard de merge
(`src/merge-ci-guard.ts`) aceita um recibo de verificação local em vez do CI.
O recibo é o arquivo `<sha completo>.json` em `~/.pi/agent/local-verify/`
(muda com `PI_LOCAL_VERIFY_DIR`).

## Uso

```
git -C <repo> checkout <head da PR>
local-verify <repo>
```

O programa (`ship/verify.blood`) recusa (rc=3) uma árvore com alterações não commitadas, roda a
receita e só grava o recibo se o código de saída for 0 e o `HEAD` e a árvore
continuarem iguais. Recusas de configuração saem com rc=2. A última linha é
`local_verify_rc=<rc> sha=<sha>`.

## De onde vem a receita

1. `package.json` rastreado no `HEAD`: o primeiro script entre `verify`,
   `verify:fast` e `test` (`pnpm` se existir `pnpm-lock.yaml`, senão `npm`).
   Essa receita sempre prevalece. Funciona também no Windows.
2. Sem `package.json` (por exemplo, repos Rust), vale o arquivo confiável
   `~/.pi/agent/local-verify-recipes.json` da conta do sistema. Não há opção
   na linha de comando nem variável de ambiente para escolher a receita: quem
   pede o recibo não escolhe o que roda. Funciona no Linux e no macOS.

```json
{
  "/caminho/real/do/repo": { "argv": ["/caminho/absoluto/verifica.sh"], "env": { "CARGO_HOME": "/x" } }
}
```

- A chave é o caminho real (`realpath`) da raiz do repo; a entrada pode ser só
  a lista `argv`.
- O executável precisa ser absoluto e ficar fora do repo (links simbólicos
  para dentro do repo são recusados). O arquivo de receitas também.
- O processo roda com `PATH=/usr/bin:/bin`, `HOME` da conta do sistema e o
  `env` configurado; nada mais do ambiente do chamador passa.
- Receita externa não é aceita no Windows: lá é preciso um script no
  `package.json`.
- Um executável que só retorna 0 gera um recibo válido: o conteúdo dele é
  responsabilidade de quem escreve o arquivo de receitas.
