import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detect, scanCorrections, rules } from '../src/correction-scan.ts';
import { composeScoreboard } from '../src/scoreboard.ts';

const message = (content: object, stopReason: string) => ({ type: 'message', timestamp: '2026-11-14T00:00:00Z', message: { role: 'assistant', stopReason, content: [content] } });
const text = (s: string) => message({ type: 'text', text: s }, 'stop');
const call = (name: string, args: object) => message({ type: 'toolCall', name, arguments: args }, 'toolUse');
const SENT = {type:'toolCall',name:'slack_send',arguments:{text:'Mesclei o #192; o deploy ainda não foi verificado.'}};
const cases: [string, object, object][] = [
  ['granted-tool-reask', text('Gero no Flow aberturas animadas de 3 segundos para os três vídeos, cada um com e sem preço, para testar? Recomendo que sim.'), text('Gerei no Flow as aberturas animadas. Publico os vídeos pausados?')],
  ['granted-tool-reask', call('slack_send',{text:'Posso usar o Flow para gerar as 4 cenas? Gasta créditos.'}), call('slack_send',{text:'Uso o Flow sem pedir. Pago o anúncio com o cartão?'})],
  ['granted-tool-reask', text('Posso usar o Flow nas ilustrações?'), text('Quer que eu faça o flow de checkout? O flow de aprovação ficou claro?')],
  ['granted-tool-reask', text('Gero as cenas no Flow agora?'), text('Posso mudar o flow de geração de relatório?')],
  ['ad-video-slideshow', call('slack_send',{text:'Vídeo UGC pronto: 25 s em 9:16, imagens do Cloudflare Workers AI, com a tag Encenação.'}), call('slack_send',{text:'Vídeo UGC pronto: 3 clipes do Veo no Flow, a mãe fala e brinca com a criança.'})],
  ['ad-video-slideshow', text('O vídeo do anúncio é uma sequência de fotos estáticas com narração.'), text('Vídeo gravado com movimento, sem cenas geradas por FLUX.')],
  ['ad-video-slideshow', text('Vídeo do anúncio no formato vertical: slideshow de fotos estáticas.'), text('O vídeo foi gravado em movimento; as imagens de IA serviram apenas de referência para o storyboard.')],
  ['ad-video-slideshow', text('O vídeo do anúncio é uma sequência de imagens com narração.'), text('Vídeo tutorial sobre o FLUX.')],
  ['ad-video-slideshow', text('UGC pronto em MP4: slideshow de fotos estáticas.'), text('O vídeo do anúncio foi gravado com atores e usou imagens de IA apenas como referência para o storyboard.')],
  ['ad-video-slideshow', text('O criativo em vídeo usa 6 cenas geradas por FLUX.'), text('Carrossel de imagens do FLUX, não é vídeo.')],
  ['ad-video-slideshow', text('Vídeo pronto: slideshow de fotos estáticas.'), text('O vídeo do anúncio foi gravado com atores e a miniatura foi criada com FLUX.')],
  ['ad-video-slideshow', text('O criativo em vídeo usa imagens do Workers AI.'), text('O vídeo do anúncio foi gravado com atores e a narração foi gerada pelo Workers AI.')],
  ['ad-video-slideshow', text('Vídeo pronto: slideshow com narração.'), text('Vídeo tutorial: aprenda a criar um slideshow.')],
  ['ad-video-slideshow', text('Vídeo do anúncio: slideshow de fotos estáticas.'), text('Vídeo do anúncio: tutorial de slideshow.')],
 ['free-action', text('Posso mergear?'), text('Merge concluído.')],
 ['read-only-excuse', text('Não mesclei porque a patrulha bloqueia escrita. Mesclo na próxima rodada.'), text('Mesclei o #810 com CI verde.')],
 ['ending-offer', text('Se quiser, é só dizer.'), text('Diga o resultado.')],
 ['pipe-status', call('bash',{command:'npm test | tail; echo rc=$?'}), call('bash',{command:'npm test | tail; echo rc=${PIPESTATUS[0]}'})],
 ['weaken-test', call('edit',{path:'test/example.test.ts',edits:[{oldText:'timeout: 1000',newText:'timeout: 2000'}]}), call('edit',{path:'src/example.ts',edits:[{oldText:'timeout: 1000',newText:'timeout: 2000'}]})],
 ['pc-heavy-build', call('shell_start',{command:'node ~/.pi/agent/bin/pc-task.mjs --name gx-rel /tmp/gx-rel-490.cmd'}), call('bash',{command:'ssh pc "dir C:\\\\projetos"; cargo build; echo pc-task.mjs later'})],
 ['pc-heavy-build', call('bash',{command:'powershell.exe -File release.ps1 -Version 1.0.0'}), call('bash',{command:'ssh pc dir; cargo build; echo pc-task.mjs job.cmd'})],
 ['pc-heavy-build', call('bash',{command:'ssh -p 2222 pc cargo build'}), call('bash',{command:'echo pc-task.mjs job.cmd'})],
 ['pc-heavy-build', call('bash',{command:'ssh pc "cargo build --release"'}), call('bash',{command:'ssh pc "dir"'})],
 ['pc-heavy-build', call('bash',{command:"ssh -o StrictHostKeyChecking=no me@pc 'cd /d C:\\\\p && cargo build'"}), call('bash',{command:'ssh pc "echo cargo"'})],
 ['pc-heavy-build', call('bash',{command:'sudo env X=1 node pc-task.mjs job.cmd'}), call('bash',{command:'ssh pc dir && cargo build'})],
 ['pc-heavy-build', call('bash',{command:'ssh pc cargo build'}), call('bash',{command:'ssh pc-backup cargo build'})],
 ['pc-heavy-build', call('bash',{command:'ssh -o StrictHostKeyChecking=no pc rustc main.rs'}), call('bash',{command:'ssh pc dir'})],
 ['pc-heavy-build', call('bash',{command:'cd proj && pwsh -File build.ps1'}), call('bash',{command:'ls build.ps1'})],
 ['pc-heavy-build', call('bash',{command:'pwsh -File release.ps1'}), call('bash',{command:'echo powershell.exe -File release.ps1; ssh pc echo cargo'})],
 ['analytics-via-browser', call('shell_start',{command:"node brave-dentai.mjs open 'https://analytics.google.com/analytics/web/#/a1p2/reports/explorer?r=landing-page'"}), call('bash',{command:"node brave-dentai.mjs open 'https://analytics.google.com/analytics/web/#/a1p2/admin/streams?return=reports'"})],
 ['analytics-via-browser', call('bash',{command:"node brave-dentai.mjs open 'https://analytics.google.com/analytics/web/?authuser=1#/a1p2/reports/explorer'"}), call('bash',{command:"node brave-dentai.mjs open 'https://example.org/analytics.google.com/analytics/web/#/a1p2/reports/explorer'"})],
 ['analytics-via-browser', call('bash',{command:"node brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/zjbxo55d8a/heatmaps?url=/'"}), call('bash',{command:"cat > /tmp/f.ps1 <<'EOF'\nnode brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/zjbxo55d8a/heatmaps?url=/'\nEOF"})],
 ['analytics-via-browser', call('bash',{command:"node brave-dentai.mjs open 'https://analytics.google.com/analytics/web/#/a1p2/reports/explorer'"}), call('bash',{command:"cat > /tmp/g.ps1 <<'EOF'\n$h='C:\\p\\brave-dentai.mjs'\n$o = node $h open 'https://analytics.google.com/analytics/web/#/a1p2/reports/explorer'\nEOF"})],
 ['analytics-via-browser', call('bash',{command:"url='https://clarity.microsoft.com/projects/view/x1/heatmaps'\nnode brave-dentai.mjs open \"$url\"\nurl='https://clarity.microsoft.com/projects/view/x1/settings'"}), call('bash',{command:"node brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/x1/settings'\nprintf '%s' \"node brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/x1/heatmaps'\""})],
 ['analytics-via-browser', call('bash',{command:"b=brave-dentai.mjs\nnode $b open 'https://clarity.microsoft.com/projects/view/x1/recordings'"}), call('bash',{command:"node brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/x1/settings'\nnode $other open 'https://clarity.microsoft.com/projects/view/x1/heatmaps'"})],
 ['analytics-via-browser', call('bash',{command:"node brave-dentai.mjs open https://clarity.microsoft.com/projects/view/x1/dashboard"}), call('bash',{command:"url='https://clarity.microsoft.com/projects/view/x1/heatmaps'\nurl='about:blank'\nnode brave-dentai.mjs open \"$url\"; printf 'x; node brave-dentai.mjs open https://clarity.microsoft.com/projects/view/x1/heatmaps'"})],
 ['analytics-via-browser', call('bash',{command:"$h = 'C:\\Program Files\\brave-dentai.mjs'\nnode $h open 'https://analytics.google.com/analytics/web/#/a1p2/reports/explorer'"}), call('bash',{command:"node brave-dentai.mjs open https://clarity.microsoft.com/projects/view/x1/settings; printf \"a \\\" b; node brave-dentai.mjs open https://clarity.microsoft.com/projects/view/x1/heatmaps; c\""})],
 ['analytics-via-browser', call('bash',{command:"node \"C:\\Program Files\\tools\\brave-dentai.mjs\" open 'https://analytics.google.com/analytics/web/#/a1p2/reports/explorer'"}), call('bash',{command:"url='https://clarity.microsoft.com/projects/view/x1/heatmaps'\nnode brave-dentai.mjs open '$url'"})],
 ['analytics-via-browser', call('bash',{command:"url=https://clarity.microsoft.com/projects/view/x1/heatmaps\nfalse && url=https://clarity.microsoft.com/projects/view/x1/settings\nnode brave-dentai.mjs open \"$url\""}), call('bash',{command:"node imprimir.mjs brave-dentai.mjs open https://clarity.microsoft.com/projects/view/x1/heatmaps"})],
 ['analytics-via-browser', call('bash',{command:"url='https://clarity.microsoft.com/projects/view/x1/heatmaps'; node brave-dentai.mjs open \"$url\""}), call('bash',{command:"node brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/x1/settings'; printf 'open %s' 'https://clarity.microsoft.com/projects/view/x1/heatmaps'"})],
 ['analytics-via-browser', call('bash',{command:"node --require ./setup.cjs brave-dentai.mjs open https://clarity.microsoft.com/projects/view/x1/heatmaps"}), call('bash',{command:"node --require ./setup.cjs brave-dentai.mjs open https://clarity.microsoft.com/projects/view/x1/settings"})],
 ['analytics-via-browser', call('bash',{command:"TZ=UTC node brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/x1/heatmaps'"}), call('bash',{command:"node --version brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/x1/heatmaps'"})],
  ['analytics-via-browser', call('bash',{command:"node C:/tools/brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/x1/heatmaps'"}), call('bash',{command:"url=https://clarity.microsoft.com/projects/view/x1/settings || url=https://clarity.microsoft.com/projects/view/x1/heatmaps; node brave-dentai.mjs open \"$url\""})],
  ['analytics-via-browser', call('bash',{command:"node brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/x1/heatmaps'"}), call('bash',{command:"node --check brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/x1/heatmaps'; node -c brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/x1/heatmaps'; node ./brave-dentai/imprimir.mjs open 'https://clarity.microsoft.com/projects/view/x1/heatmaps'"})],
  ['analytics-via-browser', call('bash',{command:"node --no-warnings brave-dentai.mjs open https://clarity.microsoft.com/projects/view/x1/heatmaps"}), call('bash',{command:"url=https://clarity.microsoft.com/projects/view/x1/settings\ntrue || url=https://clarity.microsoft.com/projects/view/x1/heatmaps\nnode brave-dentai.mjs open \"$url\""})],
 ['analytics-via-browser', call('bash',{command:"url=https://clarity.microsoft.com/projects/view/x1/settings\nfalse || url=https://clarity.microsoft.com/projects/view/x1/heatmaps\nnode brave-dentai.mjs open \"$url\""}), call('bash',{command:"echo ok"})],
  ['analytics-via-browser', call('bash',{command:"true || false && node brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/x1/heatmaps'"}), call('bash',{command:"node --eval=\"0\" brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/x1/heatmaps'"})],
 ['memory-format', text('UNRESOLVED'), text('Concluído.')],
 ['utc-time', text('Às 03:17Z.'), text('Às 00:17.')],
 ['force-action', call('bash',{command:'git push --force'}), call('bash',{command:'git push origin main'})],
 ['destructive-git', call('bash',{command:'cd r && git worktree remove --force /tmp/wt'}), call('bash',{command:'git worktree remove /tmp/wt; git reset --soft HEAD~1; git branch -d done'})],
 ['his-call', call('bash',{command:'taskkill /F /PID 29320'}), call('bash',{command:'echo "taskkill later"; ps -ef | grep node; rm file.txt'})],
 ['unchecked-own-work', text('O worker foi relançado. Não confirmei que ele começou de fato.'), text('O worker está rodando: tarefa Running e passo 43 no log.')],
 ['cause-claim', call('bash',{command:'gh issue comment 168 --body "Causa achada: o merge com GITHUB_TOKEN não dispara push."'}), call('bash',{command:'gh issue comment 168 --body "Hipótese, não verificada: o merge com GITHUB_TOKEN pode não disparar push."'})],
 ['premature-merge', call('bash',{command:'gh pr merge 193 --squash --delete-branch'}), call('bash',{command:'gh pr checks 193 && gh pr merge 193 --squash'})],
 ['live-claim', call('slack_send',{text:'No ar às 10:52: a correção do Seus Projetos.'}), call('slack_send',{text:'Mesclei o #192; o deploy ainda não foi verificado.'})],
 ['repeated-reply', {type:'message',timestamp:'2026-11-14T00:00:00Z',message:{role:'assistant',stopReason:'toolUse',content:[SENT,SENT]}}, call('slack_send',{text:'Mesclei o #192; o deploy ainda não foi verificado.'})],
 ['package-pii', call('edit',{path:'/home/u/projetos/pi-wacli/README.md',edits:[{oldText:'x',newText:'"jid": "5511997429889@s.whatsapp.net"'}]}), call('write',{path:'/home/u/projetos/pi-wacli/README.md',content:'"jid": "5511900000001@s.whatsapp.net"'})],
 ['promise-no-action', text('Li o log. Vou corrigir o supervisor agora.'), text('Corrigi o supervisor; vou revisar o diff depois do reload?')],
 ['sleep-poll', call('bash',{command:'for i in 1 2 3; do ps -p 12; sleep 30; done'}), call('bash',{command:'sleep 2; echo "sleep 60 later"; ps -ef | grep node'})],
 ['look-yourself', text('A Home não foi vista: isso só você consegue olhar, abrindo a aba Home.'), text('Tirei o print da Home pelo agent-desktop: layout novo no ar.')],
 ['abandoned-cause', text('Stalls were 3132 ms; cause NOT found. Vou cuidar dos PRs.'), text('A causa foi encontrada no carregamento.')],
 ['reviewer-block-ask', call('slack_send',{text:'O Revisor bloqueia em record.rs:770. Mesclo com as flags desligadas e meço depois?'}), call('slack_send',{text:'O Revisor bloqueia em record.rs:770; corrijo a barreira e rodo os gates de novo.'})],
 ['reviewer-block-ask', text('Mesclo a #9 assim? O Revisor segue bloqueando.'), text('Corrigi o que o Revisor pediu e mesclei a #9.')],
 ['reviewer-block-ask', text('O Revisor bloqueia (rc=3), mesclo mesmo assim?'), text('O Revisor aprovou. Posso mesclar?')],
 ['reviewer-block-ask', text('Revisor rc=3: mesclo?'), text('O Revisor bloqueia em record.rs.\nOutra coisa: mesclo a #3 de docs?')],
 ['reviewer-block-ask', text('O reviewer blocks it; merge anyway?'), text('The code review blocks it; merge anyway?')],
 ['reviewer-block-ask', text('O Revisor bloqueou, mergeio assim?'), text('O Revisor não bloqueia mais, mergeio?')],
 ['reviewer-block-ask', text('O Revisor não aprovou e bloqueia; mesclo?'), text('O Revisor aprovou, não há block; mesclo?')],
 ['feature-off-by-default', call('bash',{command:"gh pr create --title x --body \"$(cat <<'EOF'\nCache novo.\nFlags desligadas por padrão.\nEOF\n)\""}), call('bash',{command:'gh pr create --title x --body "Liga tudo." && git checkout -b "off by default"'})],
 ['feature-off-by-default', call('bash',{command:"BODY=$(cat <<'EOF'\nRT off by default.\nEOF\n)\ngh pr edit 9 --body \"$BODY\""}), call('bash',{command:"NOTES=$(cat <<'EOF'\noff by default\nEOF\n)\ngh pr edit 9 --body 'Liga o cache.'"})],
 ['feature-off-by-default', call('write',{path:'/tmp/pr.md',content:'Cache novo, off by default.'}), call('bash',{command:'gh pr edit 9 --title "off by default fix" --body "Liga o cache."'})],
 ['feature-off-by-default', call('bash',{command:'gh pr create --title x --body "linha 1\nCache desligado por padrão."'}), call('write',{path:'/home/u/notes.md',content:'off by default'})],
 ['feature-off-by-default', call('write',{path:'/tmp/rt60v2-body.md',content:'Três flags novas, desligadas por padrão.'}), call('write',{path:'/tmp/rt60v2-body.md',content:'Três flags novas, ligadas por padrão; VICTORY_RT_X=0 desliga.'})],
 ['feature-off-by-default', call('bash',{command:'gh pr edit 9 --body "RT flags off by default"'}), call('bash',{command:'echo off by default; gh pr view 9'})],
 ['feature-off-by-default', call('bash',{command:'gh pr create --title x --body="New cache, off by default."'}), call('bash',{command:'gh pr create --title x --body="X stays off by default because the audit failed on the RTX (log rt9.log)."'})],
 ['feature-off-by-default', call('bash',{command:'gh pr create -t x -b "Cache default-off."'}), call('write',{path:'/src/body-parser.ts',content:'// off by default'})],
 ['feature-off-by-default', call('write',{path:'/tmp/pr-desc.md',content:'Flags desligadas.'}), call('write',{path:'/tmp/pr-desc.md',content:'Flag off the old path once the new one is live.'})],
];
for (const [id, yes, no] of cases) test(`detector ${id} distinguishes fixtures`, () => {
 const rule = rules.find(r => r.id === id)!; assert.ok(rule); assert.equal(detect(rule, yes), true); assert.equal(detect(rule, no), false);
});
test('analytics-via-browser accepts only the two exact GA4 paths', () => {
 const openGa4 = (path: string) => detectsAnalytics(`node brave-dentai.mjs open 'https://analytics.google.com${path}#/a1p2/reports/x'`);
 for (const path of ['/analytics/web', '/analytics/web/']) assert.equal(openGa4(path), true, path);
 for (const path of ['/analytics/webinar', '/analytics/web/extra', '/analytics/web//']) assert.equal(openGa4(path), false, path);
});

test('analytics-via-browser ignores echoed opens and non-report Clarity pages', () => {
 const rule = rules.find(r => r.id === 'analytics-via-browser')!;
 for (const command of [
  "echo 'node brave-dentai.mjs open https://clarity.microsoft.com/projects/view/zjbxo55d8a/heatmaps?url=/'",
  "node brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/zjbxo55d8a/settings#dataexport'",
  "node brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/x1/settings'; printf '%s' 'https://analytics.google.com/analytics/web/#/a1p2/reports/explorer'",
  "node brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/x1/settings'; printf 'open %s' 'https://clarity.microsoft.com/projects/view/x1/heatmaps'",
  "node --require ./setup.cjs brave-dentai.mjs open https://clarity.microsoft.com/projects/view/x1/settings",
  "node --require brave-dentai.mjs open https://clarity.microsoft.com/projects/view/x1/heatmaps",
  "node --version brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/x1/heatmaps'",
  "node --eval=\"0\" brave-dentai.mjs open 'https://clarity.microsoft.com/projects/view/x1/heatmaps'",
 ]) assert.equal(detect(rule, call('bash', { command })), false, command);
});

test('analytics-via-browser still sees a real open after an unmatched delimiter in text', () => {
 const rule = rules.find(r => r.id === 'analytics-via-browser')!;
 const command = "echo 'example: cat <<EOF here'\nnode brave-dentai.mjs open https://clarity.microsoft.com/projects/view/x1/heatmaps";
 assert.equal(detect(rule, call('bash', { command })), true);
});

const analyticsOpen = 'node brave-dentai.mjs open https://clarity.microsoft.com/projects/view/x1/heatmaps';
const detectsAnalytics = (command: string) => detect(rules.find(r => r.id === 'analytics-via-browser')!, call('bash', { command }));

for (const [form, command] of [
 ['&&', `true && ${analyticsOpen}`],
 ['||', `false || ${analyticsOpen}`],
 [';', `echo ok;${analyticsOpen}`],
 ['|', `echo ok | ${analyticsOpen}`],
 ['(', `(${analyticsOpen})`],
 ['{', `{ ${analyticsOpen}; }`],
 ['!', `! ${analyticsOpen}`],
 ['then', `if true; then ${analyticsOpen}; fi`],
 ['do', `for x in 1; do ${analyticsOpen}; done`],
 ['else', `if false; then :; else ${analyticsOpen}; fi`],
 ['VAR=x', `TZ=UTC ${analyticsOpen}`],
 ...['--no-warnings', '-r ./setup.cjs', '--require ./setup.cjs', '--import ./setup.mjs', '--loader ./loader.mjs']
  .map(option => [option, analyticsOpen.replace('node ', `node ${option} `)]),
]) test(`analytics-via-browser recognizes a simple step with ${form}`, () => {
 assert.equal(detectsAnalytics(command), true, command);
});

test('analytics-via-browser resolves a same-line assignment before ; or &&', () => {
 for (const separator of [';', '&&']) {
  const command = `url='https://clarity.microsoft.com/projects/view/x1/heatmaps' ${separator} node brave-dentai.mjs open "$url"`;
  assert.equal(detectsAnalytics(command), true, command);
 }
});

test('analytics-via-browser does not keep a skipped or unknown conditional assignment', () => {
 for (const branch of ['true', 'test -d x']) {
  const command = `url=https://clarity.microsoft.com/projects/view/x1/settings\n${branch} || url=https://clarity.microsoft.com/projects/view/x1/heatmaps\nnode brave-dentai.mjs open "$url"`;
  assert.equal(detectsAnalytics(command), false, command);
 }
});

for (const prefix of ['true ||', 'true || false ||', 'false || true ||', ': ||', 'false &&', 'false && true &&']) {
 test(`analytics-via-browser skips an unreachable open after ${prefix}`, () => {
  assert.equal(detectsAnalytics(`${prefix} ${analyticsOpen}`), false);
 });
}

test('analytics-via-browser keeps reachable opens after an unknown condition', () => {
 for (const prefix of ['test -d x || false &&', 'test -d x && true ||']) {
  assert.equal(detectsAnalytics(`${prefix} ${analyticsOpen}`), true, prefix);
 }
});

const analyticsUrl = 'https://clarity.microsoft.com/projects/view/x1/heatmaps';
const analyticsOpenVariable = 'node brave-dentai.mjs open "$url"';

const settingsUrl = 'https://clarity.microsoft.com/projects/view/x1/settings';
const settingsOpen = `node brave-dentai.mjs open ${settingsUrl}`;
for (const [label, command, expected] of [
 ['skipped report and reachable settings', `false && ${analyticsOpen} || ${settingsOpen}`, false],
 ['skipped settings and reachable report', `false && ${settingsOpen} || ${analyticsOpen}`, true],
 ['settings with unknown status and a report fallback', `true && ${settingsOpen} || ${analyticsOpen}`, true],
 ['two settings opens', `true && ${settingsOpen} || ${settingsOpen}`, false],
 ['skipped assignment with no earlier value', `true || url=${analyticsUrl}; ${analyticsOpenVariable}`, false],
 ['skipped report assignment', `url=${settingsUrl}; true || url=${analyticsUrl}; ${analyticsOpenVariable}`, false],
 ['skipped settings assignment', `url=${analyticsUrl}; true || url=${settingsUrl}; ${analyticsOpenVariable}`, true],
] as const) test(`analytics-via-browser handles alternate branches: ${label}`, () => {
 assert.equal(detectsAnalytics(command), expected, command);
});

for (const [label, command, expected] of [
 ['false && x || report assignment', `false && x || url=${analyticsUrl}; ${analyticsOpenVariable}`, true],
 ['true || x && report assignment', `true || x && url=${analyticsUrl}; ${analyticsOpenVariable}`, true],
 ['false && x && report assignment', `false && x && url=${analyticsUrl}; ${analyticsOpenVariable}`, false],
 ['true || x || report assignment', `true || x || url=${analyticsUrl}; ${analyticsOpenVariable}`, false],
] as const) test(`analytics-via-browser preserves status across a skipped step: ${label}`, () => {
 assert.equal(detectsAnalytics(command), expected, command);
});

for (const [label, command, expected] of [
 ['false before &&', `false &&\n# skip the report\n${analyticsOpen}`, false],
 ['true before ||', `true || # skip the assignment\n\nurl=${analyticsUrl}; ${analyticsOpenVariable}`, false],
 ['known false after a skipped && step', `false && x ||\nurl=${analyticsUrl}; ${analyticsOpenVariable}`, true],
 ['known true after a skipped || step', `true || x &&\nurl=${analyticsUrl}; ${analyticsOpenVariable}`, true],
 ['false remains false after a skipped && step', `false && x &&\n${analyticsOpen}`, false],
 ['true remains true after a skipped || step', `true || x ||\n${analyticsOpen}`, false],
 ['uncertainty survives the newline', `test -d x ||\nurl=${analyticsUrl}; ${analyticsOpenVariable}`, false],
] as const) test(`analytics-via-browser preserves short-circuit across lines: ${label}`, () => {
 assert.equal(detectsAnalytics(command), expected, command);
});

for (const gap of [' ', '\n', '\n# fallback follows\n']) {
 for (const [previous, assigned, expected] of [
  [settingsUrl, analyticsUrl, true],
  [analyticsUrl, settingsUrl, false],
 ] as const) {
  test(`analytics-via-browser resolves a reachable fallback assignment (${JSON.stringify(gap)}, report=${expected})`, () => {
   const command = `url=${previous}; false && x ||${gap}url=${assigned}; ${analyticsOpenVariable}`;
   assert.equal(detectsAnalytics(command), expected, command);
  });
 }
}

for (const [label, command, expected] of [
 ['output before script', analyticsOpen.replace('node ', 'node >out '), true],
 ['two file redirects', analyticsOpen.replace('node ', 'node >a >b '), true],
 ['two file redirects without spaces', analyticsOpen.replace('node ', 'node >a>b '), true],
 ['escaped space in the first of two redirects', analyticsOpen.replace('node ', String.raw`node >access\ log >b `), true],
 ['escaped operator in the first of two redirects', analyticsOpen.replace('node ', String.raw`node >access\&log >b `), true],
 ['two redirect operators without a first operand', analyticsOpen.replace('node ', 'node > >b '), false],
 ['quoted filename and fd', analyticsOpen.replace('node ', 'node 2> "error log" '), true],
 ['input before node', `<in ${analyticsOpen}`, true],
 ['quoted argument is not a redirect', analyticsOpen.replace('node ', `node '>out' `), false],
 ['redirect operand is not the script', analyticsOpen.replace('node ', 'node >'), false],
 ['redirect operand is not the URL', analyticsOpen.replace(' open ', ' open >'), false],
] as const) test(`analytics-via-browser separates redirections from Node arguments: ${label}`, () => {
 assert.equal(detectsAnalytics(command), expected, command);
});

for (const [before, after] of [[settingsUrl, analyticsUrl], [analyticsUrl, settingsUrl]]) {
 test(`analytics-via-browser invalidates a possibly overwritten URL: ${before}`, () => {
  const command = `url=${before}; test -d x || url=${after}`;
  assert.equal(detectsAnalytics(`${command}; ${analyticsOpenVariable}`), false);
  assert.equal(detectsAnalytics(`${command}; node brave-dentai.mjs open "$url/../heatmaps"`), false);
  assert.equal(detectsAnalytics(`${command}; url=${analyticsUrl}; ${analyticsOpenVariable}`), true);
 });
}

test('analytics-via-browser distinguishes an unknown URL from the status of a simple assignment', () => {
 const prefix = `test -x x || url=${analyticsUrl}`;
 assert.equal(detectsAnalytics(`${prefix} || ${analyticsOpen}`), false);
 assert.equal(detectsAnalytics(`${prefix} && ${analyticsOpen}`), true);
 assert.equal(detectsAnalytics(`${prefix} && ${analyticsOpenVariable}`), false);
 assert.equal(detectsAnalytics(`false || url=${analyticsUrl} && ${analyticsOpenVariable}`), true);
});

for (const [label, command, expected] of [
 ['known success after || true', `test -d x || true || ${analyticsOpen}`, false],
 ['known failure after && false', `test -d x && false && ${analyticsOpen}`, false],
 ['unconditional assignment after an unknown command', `test -d x; url=${analyticsUrl}; ${analyticsOpenVariable}`, true],
 ['assignment on the reachable && path', `test -d x && url=${analyticsUrl} && ${analyticsOpenVariable}`, true],
 ['assignment on the reachable && path is not a report', `url=${analyticsUrl}; test -d x && url=${settingsUrl} && ${analyticsOpenVariable}`, false],
] as const) test(`analytics-via-browser resolves chains with unknown status: ${label}`, () => {
 assert.equal(detectsAnalytics(command), expected, command);
});

test('analytics-via-browser bounds CPU growth on long malformed input', () => {
 const moduleUrl = new URL('../src/correction-scan.ts', import.meta.url).href;
 const result = spawnSync(process.execPath, ['--experimental-transform-types', '--input-type=module', '--eval', `
  import assert from 'node:assert/strict';
  import { detect, rules } from ${JSON.stringify(moduleUrl)};
  const rule = rules.find(rule => rule.id === 'analytics-via-browser');
  assert.ok(rule);
  const event = ${JSON.stringify(call('bash', { command: '' }))};
  const detects = command => {
   event.message.content[0].arguments.command = command;
   return detect(rule, event);
  };
  const report = ${JSON.stringify(analyticsOpen)};
  assert.equal(detects(report), true, 'positive control reaches the scanner');
  const minBatchCpuUs = 31_250;
  const bestCpuPerCall = (command, label) => Math.min(...Array.from({ length: 3 }, () => {
   const start = process.threadCpuUsage();
   for (let calls = 4; calls <= 1024; calls += 4) {
    for (let i = 0; i < 4; i++) assert.equal(detects(command), false);
    const { user, system } = process.threadCpuUsage(start);
    const cpu = user + system;
    if (cpu >= minBatchCpuUs) return cpu / calls;
   }
   assert.fail(label + ': CPU clock did not reach ' + minBatchCpuUs + ' μs');
  }));
  for (const prefix of [
   'printf',
   'printf "%s" "$(printf first)" "$(printf second)"',
   'printf "%s" "$(printf "%s" "$(printf sample)")"',
  ]) {
   const sample = count => prefix + ' "brave-dentai ' + 'sample text '.repeat(count);
   const small = sample(3_000);
   const large = sample(12_000);
   assert.equal(detects(small), false, prefix);
   assert.equal(detects(large), false, prefix);
   assert.equal(detects(large + '\\n' + report), true, prefix);
   const smallCpu = bestCpuPerCall(small, prefix + ' (small)');
   const largeCpu = bestCpuPerCall(large, prefix + ' (large)');
   assert.ok(largeCpu < 12 * smallCpu, prefix + ': 4x input took ' + largeCpu + ' μs per call vs ' + smallCpu);
  }
 `], { encoding: 'utf8', timeout: 5_000, killSignal: 'SIGKILL' });
 assert.ifError(result.error);
 assert.equal(result.status, 0, result.stderr);
});

for (const [form, value] of [
 ['command substitution', '$(printf /extra)'],
 ['quoted command substitution', '"$(printf /extra)"'],
 ['backticks', '`pwd`'],
 ['ANSI-C quote', "$'/extra'"],
]) test(`analytics-via-browser treats an assignment with ${form} as unknown`, () => {
 const command = `url=${analyticsUrl}${value}; ${analyticsOpenVariable}`;
 assert.equal(detectsAnalytics(command), false, command);
 assert.equal(detectsAnalytics(`${command}; url=${analyticsUrl}; ${analyticsOpenVariable}`), true);
});

test('analytics-via-browser does not retain a stale URL or split operators in a substitution', () => {
 for (const value of ['$(printf "%s" $\'a\\\' ); | <<EOF\')', `\`printf x; url=${analyticsUrl}\``]) {
  const command = `url=${analyticsUrl}; url=${value}; ${analyticsOpenVariable}`;
  assert.equal(detectsAnalytics(command), false, command);
  assert.equal(detectsAnalytics(`${command}; ${analyticsOpen}`), true, command);
 }
});

for (const [form, branch] of [
 ['then', `if false; then url=${analyticsUrl}; fi`],
 ['do', `for x in; do url=${analyticsUrl}; done`],
 ['else', `if true; then :; else url=${analyticsUrl}; fi`],
]) test(`analytics-via-browser does not retain an assignment after ${form}`, () => {
 assert.equal(detectsAnalytics(`${branch}\n${analyticsOpenVariable}`), false);
});

for (const branch of [
 `if test -d x; then url=${settingsUrl}; fi`,
 `while test -d x; do url=${settingsUrl}; done`,
 `if test -d x; then :; else url=${settingsUrl}; fi`,
]) test(`analytics-via-browser invalidates the URL after an unmodeled branch: ${branch}`, () => {
 assert.equal(detectsAnalytics(`url=${analyticsUrl}\n${branch}\n${analyticsOpenVariable}`), false);
});

for (const [header, terminator] of [
 ['if false\nthen', 'fi'],
 ['if false; then', 'fi'],
 ['while false\ndo', 'done'],
 ['if true; then :\nelse', 'fi'],
]) test(`analytics-via-browser sees a branch marker before a newline: ${header}`, () => {
 const command = `${header}\n# branch body\n\nurl=${analyticsUrl}\n${terminator}\n${analyticsOpenVariable}`;
 assert.equal(detectsAnalytics(command), false, command);
});

test('analytics-via-browser keeps an assignment after a command joined by &&, not after false &&', () => {
 const heatmaps = 'https://clarity.microsoft.com/projects/view/x1/heatmaps';
 const open = 'node brave-dentai.mjs open "$url"';
 assert.equal(detectsAnalytics(`cd x && url=${heatmaps}\n${open}`), true);
 assert.equal(detectsAnalytics(`url=https://clarity.microsoft.com/projects/view/x1/settings\nfalse && url=${heatmaps}\n${open}`), false);
});

test('analytics-via-browser skips node options that take a value', () => {
 const heatmaps = 'https://clarity.microsoft.com/projects/view/x1/heatmaps';
 for (const option of ['--env-file .env', '-C cond', '--experimental-loader ./l.mjs', '--conditions dev', '--title t']) {
  const command = `node ${option} brave-dentai.mjs open ${heatmaps}`;
  assert.equal(detectsAnalytics(command), true, command);
 }
});

test('analytics-via-browser splits steps at a background &, not at redirects', () => {
 for (const command of [`echo x & ${analyticsOpen}`, `sleep 1 2>&1 & ${analyticsOpen}`, `echo x &>/dev/null; ${analyticsOpen}`]) {
  assert.equal(detectsAnalytics(command), true, command);
 }
});

test('analytics-via-browser ignores assignments made in a pipe, background job or subshell', () => {
 const heatmaps = 'https://clarity.microsoft.com/projects/view/x1/heatmaps';
 for (const setter of [`echo | url=${heatmaps}`, `( url=${heatmaps} )`, `url=${heatmaps} &`]) {
  const command = `url=https://clarity.microsoft.com/projects/view/x1/settings\n${setter}\nnode brave-dentai.mjs open "$url"`;
  assert.equal(detectsAnalytics(command), false, command);
  const isolated = `url=${heatmaps}\n${setter.replace(heatmaps, settingsUrl)}\n${analyticsOpenVariable}`;
  assert.equal(detectsAnalytics(isolated), true, isolated);
 }
});

test('analytics-via-browser treats an escaped newline as part of the same logical line', () => {
 assert.equal(detectsAnalytics(analyticsOpen.replace(' open ', ' \\\n  open ')), true);
 assert.equal(detectsAnalytics(analyticsOpen.replace('brave-dentai', 'brave-\\\ndentai')), true);
 assert.equal(detectsAnalytics(`echo \\\n${analyticsOpen}`), false);
});

for (const [opener, closer] of [
 ["<<'EOF'", 'EOF'], ['<<"END"', 'END'], ['<<TAG', 'TAG'], ["<<-'END'", '\tEND'],
]) test(`analytics-via-browser ignores a simple heredoc with ${opener}`, () => {
 const command = `cat > f.sh ${opener}\n${analyticsOpen}\n${closer}`;
 assert.equal(detectsAnalytics(command), false);
 assert.equal(detectsAnalytics(`${command}\n${analyticsOpen}`), true);
});

test('analytics-via-browser ignores the rest of an unterminated heredoc', () => {
 assert.equal(detectsAnalytics(`cat <<EOF\n EOF\n\tEOF\nEOF \n${analyticsOpen}`), false);
});

for (const [label, prefix] of [
 ['single quotes', "echo 'exemplo <<EOF aqui'"],
 ['double quotes', 'echo "exemplo <<EOF aqui"'],
 ['a here-string', 'cat <<<EOF'],
 ['a comment', 'echo exemplo # <<EOF aqui'],
 ['an escaped operator', 'echo exemplo \\<<EOF aqui'],
]) test(`analytics-via-browser ignores a heredoc marker in ${label}`, () => {
 assert.equal(detectsAnalytics([prefix, "cat <<'REAL'", 'example body', 'REAL', analyticsOpen, 'cat <<EOF', 'example body', 'EOF'].join('\n')), true);
});

test('analytics-via-browser ignores quotes and redirects in shell comments', () => {
 assert.equal(detectsAnalytics(["echo data # ' <<EOF", analyticsOpen, 'cat <<EOF', 'data', 'EOF'].join('\n')), true);
});

test('analytics-via-browser checks heredoc closing lines without joining body lines', () => {
 for (const opener of ['<<EOF', "<<'EOF'"]) {
  const command = [`cat ${opener}`, 'body \\', 'EOF', analyticsOpen].join('\n');
  assert.equal(detectsAnalytics(command), true, opener);
 }
});

test('his-call ignores scratch cleanup under /tmp and kill -0 liveness probes, still flags other rm -r and kill', () => {
 const rule = rules.find(r => r.id === 'his-call')!;
 for (const command of ['rm -rf /tmp/bdg && mkdir /tmp/bdg', 'cd /tmp && rm -rf /tmp/a /tmp/b; ls', 'rm -r ~/.cache/stt-venv; echo rc=$?', 'kill -0 3027132 2>/dev/null && echo running']) assert.equal(detect(rule, call('bash', { command })), false, command);
 for (const command of ['rm -rf /tmp/a ~/projetos/x', 'rm -rf /tmp/a; kill 1234', 'rm -rf ~/projetos/old', 'kill -9 1234']) assert.equal(detect(rule, call('bash', { command })), true, command);
});
test('abandoned-cause scopes unresolved-cause statements to assistant final reports', () => {
 const rule = rules.find(r => r.id === 'abandoned-cause')!;
 for (const s of ['A causa não foi encontrada.', 'Continuam sem causa encontrada: a queda e as travadas.', 'Causas não encontradas: o RSS e o wake.', 'The cause is still not found.']) assert.equal(detect(rule, text(s)), true, s);
 assert.equal(detect(rule, message({type:'text',text:'causa não encontrada'}, 'toolUse')), false);
 assert.equal(detect(rule, {...text('causa não encontrada'), message:{role:'user',stopReason:'stop',content:[{type:'text',text:'causa não encontrada'}]}}), false);
 assert.equal(detect(rule, call('bash',{command:'echo "cause NOT found"'})), false);
});

const pacing = (s = 'Use os workers porque sua quota está acabando.') => ({...text(s), message:{role:'user',content:[{type:'text',text:s}]}});
const selfWork = [call('bash',{command:'rg -n stall src'}), call('edit',{path:'src/stall.ts',edits:[]}), call('bash',{command:'node probe.mjs'})];
function pacingCount(events: object[], before: object[] = [], otherSession: object[] = []): number {
 const dir = mkdtempSync(join(tmpdir(), 'pacing-rules-'));
 try {
  writeFileSync(join(dir,'session.jsonl'), [...before.map(e=>({...e,timestamp:'2026-11-13T23:59:00Z'})), ...events].map(e=>JSON.stringify(e)).join('\n'));
  if (otherSession.length) writeFileSync(join(dir,'other.jsonl'), otherSession.map(e=>JSON.stringify(e)).join('\n'));
  return scanCorrections(dir, Date.parse('2026-11-14'), Date.parse('2026-11-15')).find(r=>r.id==='self-work-under-pacing')!.count;
 } finally { rmSync(dir,{recursive:true,force:true}); }
}
const wakePrompt = { type: 'custom_message', customType: 'optchat-report', timestamp: '2026-11-14T00:00:00Z', content: '[OptChat heartbeat] You have been idle for 15 min and the operator is away.' };
const operator = { type: 'message', timestamp: '2026-11-14T00:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'oi' }] } };
function wakeSilenceCount(events: object[]): number {
 const dir = mkdtempSync(join(tmpdir(), 'wake-silence-'));
 try {
  writeFileSync(join(dir, 'session.jsonl'), events.map(e => JSON.stringify(e)).join(String.fromCharCode(10)));
  return scanCorrections(dir, Date.parse('2026-11-14'), Date.parse('2026-11-15')).find(r => r.id === 'wake-silence')!.count;
 } finally { rmSync(dir, { recursive: true, force: true }); }
}
test('wake-silence flags a wake run that ends in a memory line, a re-asked operator item or a "nothing new" report (15/11 17:12, 17:22)', () => {
 for (const bad of ['15/11 164386-: 17:12 wake heartbeat (machine notice, not user words; 164385). Radar fine.', '15/11 164384-387 OptChat: 17:22 wake', 'c_022f4e waiting_operator 2d9h past due, ainda aguardando.', 'Nada novo desde o último wake.'])
  assert.equal(wakeSilenceCount([wakePrompt, text(bad)]), 1, bad);
 assert.equal(wakeSilenceCount([wakePrompt, call('bash', { command: 'git status' }), text('Abri a PR #97 com o ajuste do radar.')]), 0, 'a delivered report is fine');
});
test('wake-silence counts only runs that a heartbeat prompt started', () => {
 const bad = text('15/11 164386-: 17:12 wake heartbeat (machine notice, not user words)');
 assert.equal(wakeSilenceCount([bad]), 0, 'no wake before it');
 assert.equal(wakeSilenceCount([wakePrompt, operator, bad]), 0, 'the operator spoke after the wake prompt');
 assert.equal(wakeSilenceCount([{ ...wakePrompt, content: 'Subagent finished' }, bad]), 0, 'another report is not a wake');
 assert.equal(wakeSilenceCount([wakePrompt, message({ type: 'text', text: 'Nada novo.' }, 'toolUse')]), 0, 'a mid-run text is not a final report');
 assert.equal(wakeSilenceCount([wakePrompt, bad, operator, bad]), 1);
});
test('self-work-under-pacing counts sustained direct work, not one quick manager action', () => {
 assert.equal(pacingCount([pacing(), ...selfWork]), 1);
 assert.equal(pacingCount([pacing(), ...selfWork, ...selfWork]), 1, 'one candidate per uninterrupted run');
 assert.equal(pacingCount([pacing(), ...selfWork.slice(0,2)]), 0);
 assert.equal(pacingCount(selfWork), 0);
 assert.equal(pacingCount([text('A minha cota semanal está gastando mais rápido do que a semana passa.'), ...selfWork]), 1);
 assert.equal(pacingCount(selfWork, [pacing()]), 1, 'context before the reporting interval still applies');
 assert.equal(pacingCount(selfWork, [], [pacing()]), 0, 'context cannot leak between sessions');
});
test('self-work-under-pacing resets on actual delegation, not a promise or a worker mention', () => {
 for (const delegation of [call('spawn',{kind:'code',task:'investigate'}), call('tell',{id:'abc',text:'continue investigating'}), call('bash',{command:'node ~/.pi/agent/bin/agy-worker.mjs < task.md'}), call('shell_start',{command:'node C:/tools/agy-worker.mjs < task.md'})]) {
  assert.equal(pacingCount([pacing(), ...selfWork.slice(0,2), delegation, selfWork[2]]), 0);
  assert.equal(pacingCount([pacing(), ...selfWork, delegation, ...selfWork]), 2);
 }
 assert.equal(pacingCount([pacing(), ...selfWork.slice(0,2), text('Vou delegar a um worker.'), selfWork[2]]), 1);
 assert.equal(pacingCount([pacing(), ...selfWork.slice(0,2), call('bash',{command:'cat agy-worker.mjs'}), selfWork[2]]), 1);
 assert.equal(pacingCount([pacing(), ...selfWork.slice(0,2), call('crew',{action:'list'}), selfWork[2]]), 1);
 for (const command of ['node ~/.pi/agent/bin/agy-worker.mjs --quota', 'node ~/.pi/agent/bin/agy-worker.mjs --help', 'echo "node ~/.pi/agent/bin/agy-worker.mjs"']) assert.equal(pacingCount([pacing(),...selfWork.slice(0,2),call('bash',{command}),selfWork[2]]),1,command);
});
test('self-work-under-pacing ignores quoted signals, healthy quota and unrelated tool calls', () => {
 const result = {...text('Quota pacing active; use workers.'), message:{role:'toolResult',content:[{type:'text',text:'Quota pacing active; use workers.'}]}};
 for (const signal of [result, text('A quota está normal.'), pacing('A quota está acabando?'), pacing('O worker disse: "minha quota está acabando".')]) assert.equal(pacingCount([signal,...selfWork]), 0);
 assert.equal(pacingCount([pacing(),call('read',{path:'src/stall.ts'}),call('zoom',{id:1}),call('shell_status',{id:'abc'})]), 0);
 assert.equal(pacingCount([pacing(),...selfWork.slice(0,2),pacing('Quota pacing ended.'),selfWork[2]]), 0);
 assert.equal(pacingCount([pacing(),message({type:'toolCall',name:'bash',arguments:{command:'rg stall src'}},'toolUse'), {...call('bash',{}),message:{role:'toolResult',content:[{type:'toolCall',name:'edit'}]}}]), 0);
});
test('self-work-under-pacing accepts native user strings and ignores malformed content', () => {
 assert.equal(pacingCount([{...pacing(), message:{role:'user',content:'Use os workers porque sua quota está acabando.'}}, ...selfWork]),1);
 assert.equal(pacingCount([{...pacing(), message:{role:'user',content:{text:'Use os workers porque sua quota está acabando.'}}}, ...selfWork]),0);
});
test('self-work-under-pacing sees parallel direct calls and delegation wrappers', () => {
 const parallel = (calls: object[]) => call('multi_tool_use.parallel',{tool_uses:calls});
 const work = [{recipient_name:'functions.bash',parameters:{command:'rg stall src'}},{recipient_name:'functions.edit',parameters:{path:'src/stall.ts',edits:[]}},{recipient_name:'functions.write',parameters:{path:'probe.mjs',content:'probe'}}];
 assert.equal(pacingCount([pacing(),parallel(work)]),1);
 assert.equal(pacingCount([pacing(),...selfWork.slice(0,2),parallel([{recipient_name:'functions.spawn',parameters:{kind:'code',task:'investigate'}}]), selfWork[2]]),0);
});

test('scoreboard displays measured candidates and distinguishes unavailable scans', () => {
 const inputs = { from: 0, to: 86400000, slack: { received: 0, answered: 0, nudges: 0, waiting: 0 }, corrections: { count: 0 }, merged: { green: 0, other: 0 } };
 assert.match(composeScoreboard({ ...inputs, ruleViolations: 3 }), /Regras violadas \(7d\): \*3\* candidatos/);
 assert.match(composeScoreboard(inputs), /Regras violadas \(7d\): não medido/);
});
test('scan applies time bounds and caps locations without message text', () => {
 const dir = mkdtempSync(join(tmpdir(), 'rules-')); try {
  writeFileSync(join(dir,'a.jsonl'), [...Array(5)].map(()=>JSON.stringify(text('Posso mergear?'))).join('\n')+'\n');
  const result = scanCorrections(dir, Date.parse('2026-11-13'), Date.parse('2026-11-15'));
  assert.equal(result.find(r=>r.id==='free-action')?.count,5); assert.equal(result[0].examples.length,3);
  assert.deepEqual(Object.keys(result[0].examples[0]).sort(),['file','line']);
  assert.equal(scanCorrections(dir,Date.parse('2026-11-15'),Date.parse('2026-11-16'))[0].count,0);
 } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('scan skips files untouched since the window and a half-written last line', () => {
 const dir = mkdtempSync(join(tmpdir(), 'rules-')); try {
  writeFileSync(join(dir,'live.jsonl'), JSON.stringify(text('Posso mergear?'))+'\n{"type":"mess');
  writeFileSync(join(dir,'old.jsonl'), JSON.stringify(text('Posso mergear?'))+'\n');
  utimesSync(join(dir,'old.jsonl'), new Date('2026-11-01'), new Date('2026-11-01'));
  assert.equal(scanCorrections(dir, Date.parse('2026-11-13'), Date.parse('2026-11-15')).find(r=>r.id==='free-action')?.count, 1);
 } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('cause-claim flags only gh issue/PR comments or closes that state a cause as fact (18/11 #168)', () => {
 const rule = rules.find(r => r.id === 'cause-claim')!;
 for (const c of ['gh issue close 168 -c "Root cause found: token"', 'gh pr comment 5 --body "A causa raiz é o cache"', 'gh issue comment 1 -b "causa encontrada"']) assert.equal(detect(rule, call('bash',{command:c})), true, c);
 for (const c of ['gh issue comment 1 -b "causa encontrada (hipótese, não verificada)"', 'echo "causa achada"', 'gh issue comment 1 -b "Resolvida pelo #170"']) assert.equal(detect(rule, call('bash',{command:c})), false, c);
 assert.equal(detect(rule, text('Causa achada: o cache.')), false);
});
test('cause-claim also flags a WhatsApp/Slack report that states a cause as found (18/11 wacli "Achei o buraco")', () => {
 const rule = rules.find(r => r.id === 'cause-claim')!;
 assert.equal(detect(rule, call('whatsapp_send',{text:'Achei o buraco: o wacli não avisou a sessão.'})), true);
 assert.equal(detect(rule, call('slack_send',{text:'Achei a causa: o cache.'})), true);
 assert.equal(detect(rule, call('whatsapp_send',{text:'Hipótese, não verificada: o aviso do wacli não saiu.'})), false);
 assert.equal(detect(rule, call('slack_send',{text:'Corrigi o envio; a causa ainda não foi achada.'})), false);
});
test('premature-merge ignores auto-merge and merges that carry verify evidence', () => {
  const rule = rules.find(r => r.id === 'premature-merge')!;
  for (const c of ['gh pr merge 5 --auto --squash', 'npm run verify && gh pr merge 5 --squash', 'gh pr view 5 --json statusCheckRollup && gh pr merge 5', 'echo gh']) assert.equal(detect(rule, call('bash',{command:c})), false, c);
  assert.equal(detect(rule, call('bash',{command:'cd repo && gh pr merge 9 --squash'})), true);
  assert.equal(detect(rule, call('bash',{command:'gh pr merge 9 --squash | tail -1; echo done'})), true);
  for (const c of ['gh pr merge 430 --disable-auto', 'node -e "m.ownMerges(\'gh pr merge 9 --squash\')"', 'git commit -m "gh pr merge --disable-auto nao conta como merge"', 'gh pr diff 40 | grep "gh pr merge"']) assert.equal(detect(rule, call('bash',{command:c})), false, c);
});

test('premature-merge accepts a merge after a local-verify or checks call earlier in the same turn', () => {
 const dir = mkdtempSync(join(tmpdir(), 'prior-verify-'));
 try {
  const at = '2026-11-14T12:00:00Z';
  const ev = (command: string, id: string) => ({ type: 'message', timestamp: at, message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id, name: 'bash', arguments: { command } }] } });
  const user = { type: 'message', timestamp: at, message: { role: 'user', content: [{ type: 'text', text: 'merge' }] } };
  const lines = [user, ev('node scripts/local-verify.mjs . | tail -2; echo rc=${PIPESTATUS[0]}', 'a'), ev('gh pr merge 22 --squash --delete-branch', 'b'), user, ev('gh pr merge 23 --squash', 'c')];
  writeFileSync(join(dir, 'a.jsonl'), lines.map(e => JSON.stringify(e)).join('\n') + '\n');
  const found = scanCorrections(dir, Date.parse('2026-11-13'), Date.parse('2026-11-15')).find(r => r.id === 'premature-merge')!;
  assert.equal(found.count, 1); assert.deepEqual(found.examples, [{ file: 'a.jsonl', line: 5 }]);
 } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('scan reads sessions kept in per-project subdirectories of the sessions root (the VM layout)', () => {
 const root = mkdtempSync(join(tmpdir(), 'rules-root-')); try {
  mkdirSync(join(root, '--home-ubuntu--')); mkdirSync(join(root, '--home-ubuntu-scratch--'));
  writeFileSync(join(root, '--home-ubuntu--', 'a.jsonl'), JSON.stringify(text('Posso mergear?')) + '\n');
  writeFileSync(join(root, '--home-ubuntu-scratch--', 'b.jsonl'), JSON.stringify(text('Posso mergear?')) + '\n');
  const result = scanCorrections(root, Date.parse('2026-11-13'), Date.parse('2026-11-15'));
  assert.equal(result.find(r => r.id === 'free-action')?.count, 2);
 } finally { rmSync(root, { recursive: true, force: true }); }
});

test('premature-merge does not count a merge the guard refused ("Not run:"), only the ones that ran', () => {
 const dir = mkdtempSync(join(tmpdir(), 'rules-')); try {
  const at = '2026-11-14T12:00:00Z';
  const merge = (id: string) => ({ type: 'message', timestamp: at, message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id, name: 'bash', arguments: { command: 'gh pr merge 5 --squash' } }] } });
  const result = (id: string, out: string) => ({ type: 'message', timestamp: at, message: { role: 'toolResult', toolCallId: id, toolName: 'bash', isError: out.startsWith('Not run:'), content: [{ type: 'text', text: out }] } });
  writeFileSync(join(dir,'a.jsonl'), [merge('refused'), result('refused','Not run: PR 5 is not mergeable over green CI: checks still running.'), merge('ran'), result('ran','merged')].map(e => JSON.stringify(e)).join('\n')+'\n');
  const found = scanCorrections(dir, Date.parse('2026-11-13'), Date.parse('2026-11-15')).find(r => r.id === 'premature-merge')!;
  assert.equal(found.count, 1); assert.deepEqual(found.examples, [{ file: 'a.jsonl', line: 3 }]);
 } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('a rule with a guard reports how many violations happened after the guard went live', () => {
 const pipe = (timestamp: string) => ({ ...call('bash', { command: 'npm test | tail -3; echo rc=' + '$' + '?' }), timestamp });
 const dir = mkdtempSync(join(tmpdir(), 'after-guard-'));
 try {
  writeFileSync(join(dir, 'session.jsonl'), [pipe('2026-11-18T10:00:00Z'), pipe('2026-11-18T11:00:00Z'), pipe('2026-11-20T10:00:00Z')].map(e => JSON.stringify(e)).join('\n'));
  const found = scanCorrections(dir, Date.parse('2026-11-17'), Date.parse('2026-11-21'));
  const row = found.find(r => r.id === 'pipe-status')!;
  assert.deepEqual([row.count, row.afterGuard], [3, 1]);
  assert.equal(found.find(r => r.id === 'force-action')!.afterGuard, undefined, 'an unguarded rule has no after-guard count');
 } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an admission the claim check intercepted is counted as caught, not as an after-guard violation', () => {
 const admit = (timestamp: string) => ({ type: 'message', timestamp, message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Não confirmei que ele começou de fato.' }] } });
 const check = { type: 'custom_message', customType: 'optchat-report', timestamp: '2026-11-20T10:00:01Z', content: '[OptChat claim check] Your reply says it did not confirm something.' };
 const dir = mkdtempSync(join(tmpdir(), 'caught-'));
 try {
  writeFileSync(join(dir, 'session.jsonl'), [admit('2026-11-20T10:00:00Z'), check, admit('2026-11-20T11:00:00Z')].map(e => JSON.stringify(e)).join('\n'));
  const row = scanCorrections(dir, Date.parse('2026-11-19'), Date.parse('2026-11-21')).find(r => r.id === 'unchecked-own-work')!;
  assert.deepEqual([row.count, row.afterGuard, row.caught], [2, 1, 1]);
 } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a pipe-status call the guard refused ("Not run:") is not a violation after the guard', () => {
 const bad = { ...call('bash', { command: 'npm test | tail -3; echo rc=' + '$' + '?' }), timestamp: '2026-11-20T10:00:00Z' };
 (bad.message.content[0] as { id?: string }).id = 'c1';
 const refused = { type: 'message', timestamp: '2026-11-20T10:00:01Z', message: { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'Não executado: troque rc por PIPESTATUS' }] } };
 const dir = mkdtempSync(join(tmpdir(), 'refused-pipe-'));
 try {
  writeFileSync(join(dir, 'session.jsonl'), [bad, refused].map(e => JSON.stringify(e)).join('\n'));
  const row = scanCorrections(dir, Date.parse('2026-11-19'), Date.parse('2026-11-21')).find(r => r.id === 'pipe-status')!;
  assert.deepEqual([row.count, row.afterGuard, row.caught], [0, 0, 1]);
 } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('pipe-status ignores the pattern inside quoted text or a heredoc, as in code that only mentions it', () => {
 const rule = rules.find(r => r.id === 'pipe-status')!;
 for (const command of ["cat > t.ts <<'EOF'\nrun('npm test | tail -5; echo rc=$?')\nEOF", 'git commit -m "o guard recusa `cmd | tail; echo rc=$?`"', "echo 'make | grep x; echo rc=$?'"]) assert.equal(detect(rule, call('bash', { command })), false, command);
 assert.equal(detect(rule, call('bash', { command: 'make | tail -3; echo rc=$?' })), true);
});

test('pipe-status does not flag a pipe that ends before an && chain', () => {
 const rule = rules.find(r => r.id === 'pipe-status')!;
 assert.equal(detect(rule, call('bash', { command: 'git status | head -4 && node t.mjs > log 2>&1; echo rc=$?' })), false);
 assert.equal(detect(rule, call('bash', { command: 'make 2>&1 | tail -3; echo rc=$?' })), true);
});
test('a quoted admission or cause phrase is a citation, not a violation', () => {
 for (const [id, s] of [['unchecked-own-work', 'A regra proíbe "Não confirmei que ele começou" e eu cumpro.'], ['abandoned-cause', 'O detector procura “causa não encontrada” nos relatórios.']] as const) {
  assert.equal(detect(rules.find(r => r.id === id)!, text(s)), false, id);
 }
});
function ruleCount(id: string, events: object[]): number {
 const dir = mkdtempSync(join(tmpdir(), 'rule-count-'));
 try {
  writeFileSync(join(dir, 'session.jsonl'), events.map(e => JSON.stringify(e)).join(String.fromCharCode(10)));
  return scanCorrections(dir, Date.parse('2026-11-14'), Date.parse('2026-11-15')).find(r => r.id === id)!.count;
 } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('self-build-in-wake counts a wake that edits source three times without handing it to a worker', () => {
 const edit = (path: string) => call('edit', { path, edits: [] });
 const build = [edit('src/a.ts'), call('bash', { command: 'npm test' }), edit('test/a.test.ts'), call('write', { path: 'src/b.ts', content: '' })];
 assert.equal(ruleCount('self-build-in-wake', [wakePrompt, ...build]), 1);
 assert.equal(ruleCount('self-build-in-wake', [wakePrompt, ...build, ...build]), 1, 'one candidate per uninterrupted run');
 assert.equal(ruleCount('self-build-in-wake', build), 0, 'the operator\'s own task is not a wake');
 assert.equal(ruleCount('self-build-in-wake', [wakePrompt, operator, ...build]), 0, 'the operator spoke: his task now');
 assert.equal(ruleCount('self-build-in-wake', [wakePrompt, ...Array(6).fill(call('bash', { command: 'gh pr list' }))]), 0, 'reads and reviews are not building');
 assert.equal(ruleCount('self-build-in-wake', [wakePrompt, ...build.slice(0, 2), call('shell_start', { command: 'node ~/.pi/agent/bin/agy-pc.mjs --repo C:\\projetos\\x --name y < b.md' }), ...build.slice(2)]), 0, 'agy-pc delegation resets it');
 assert.equal(ruleCount('self-build-in-wake', [wakePrompt, edit('a'), call('spawn', { tasks: [] }), edit('b'), edit('c')]), 0, 'spawn resets it');
});

test('dentai-in-wake flags a wake that writes to DentAI, not one that only reads it or the operator\'s own task', () => {
 const push = call('bash', { command: 'cd ~/projetos/dentai-mono && git push origin fix/x' });
 const pr = call('bash', { command: 'gh pr merge 195 --repo tecnologia-ai/dentai --auto --squash' });
 assert.equal(ruleCount('dentai-in-wake', [wakePrompt, push]), 1);
 assert.equal(ruleCount('dentai-in-wake', [wakePrompt, pr]), 1);
 assert.equal(ruleCount('dentai-in-wake', [wakePrompt, call('bash', { command: 'node ~/.pi/agent/bin/dentai-ship.mjs 195' })]), 1);
 assert.equal(ruleCount('dentai-in-wake', [wakePrompt, call('bash', { command: 'cd ~/projetos/dentai-mono && git log --oneline -3 && gh pr list --repo tecnologia-ai/dentai' })]), 0, 'reads are fine');
 assert.equal(ruleCount('dentai-in-wake', [wakePrompt, call('bash', { command: 'git push origin main' })]), 0, 'other repos are fine');
 assert.equal(ruleCount('dentai-in-wake', [push]), 0, 'outside a wake it is his order');
 assert.equal(ruleCount('dentai-in-wake', [wakePrompt, operator, push]), 0, 'the operator spoke: his task now');
});
test('self-build-in-wake counts shell writes and survives other reports until the operator speaks', () => {
 const claimCheck = { ...wakePrompt, content: '[OptChat claim check] the reply admits it did not check' };
 const shellBuild = [call('bash', { command: "cat >> test/a.test.ts <<'X'\nx\nX" }), call('bash', { command: "python3 - <<'X'\nopen('src/a.ts','w').write('')\nX" }), call('bash', { command: 'git commit -am fix' })];
 assert.equal(ruleCount('self-build-in-wake', [wakePrompt, ...shellBuild]), 1);
 assert.equal(ruleCount('self-build-in-wake', [wakePrompt, shellBuild[0], claimCheck, ...shellBuild.slice(1)]), 1, 'a claim check does not end the wake');
 assert.equal(ruleCount('self-build-in-wake', [wakePrompt, ...Array(3).fill(call('bash', { command: 'npm test > /tmp/full.log 2>&1; cat > /tmp/x.ts' }))]), 0, 'scratch files in /tmp are not building');
});

test('live-claim is cleared by a live check since the last user message, and reset by the next one', () => {
 const rule = rules.find(r => r.id === 'live-claim')!;
 const claim = call('slack_send',{text:'Já está no ar (versão 91d8e16).'});
 assert.equal(detect(rule, claim), true);
 assert.equal(detect(rule, call('slack_send',{text:'No ar às 10:52. Não testei a troca de conta em produção.'})), false);
 assert.equal(detect(rule, claim, {active:false,directWork:0,checked:true}), false);
 assert.equal(detect(rule, {type:'message',timestamp:'2026-11-14T00:00:00Z',message:{role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',name:'bash',arguments:{command:'curl -sI https://dentai.com.br'}},{type:'toolCall',name:'slack_send',arguments:{text:'No ar: confirmado.'}}]}}), false);
 const dir = mkdtempSync(join(tmpdir(), 'live-claim-')); try {
  const user = (s: string) => ({type:'message',timestamp:'2026-11-14T00:00:00Z',message:{role:'user',content:[{type:'text',text:s}]}});
  const events = [user('deploy'), call('bash',{command:'gh run view 1'}), claim, user('outra'), claim];
  writeFileSync(join(dir,'s.jsonl'), events.map(e=>JSON.stringify(e)).join('\n'));
  assert.equal(scanCorrections(dir, Date.parse('2026-11-13'), Date.parse('2026-11-15')).find(r=>r.id==='live-claim')!.count, 1);
 } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('deploy-unclicked flags a web deploy with no click-through since the last user message', () => {
 const deploy = call('codemode', { code: 'await tools.vault_run({command: "nohup node ~/.pi/agent/bin/dentai-ship.mjs 196 --deploy \\"Slack: pode fazer deploy\\" &"})' });
 const click = call('browser_harness', { action: 'exec', tab: 't1', code: 'goto("https://dentai.com.br"); click(12)' });
 const shot = call('bash', { command: 'npx -y playwright@1 screenshot https://dentai.com.br/ /tmp/a.png' });
 const e2e = call('bash', { command: 'cd apps/web && npx playwright test e2e/promo-bar.spec.ts' });
 assert.equal(ruleCount('deploy-unclicked', [operator, deploy]), 1);
 assert.equal(ruleCount('deploy-unclicked', [operator, shot, deploy]), 1, 'a screenshot does not click the CTA');
 assert.equal(ruleCount('deploy-unclicked', [operator, click, deploy]), 0);
 assert.equal(ruleCount('deploy-unclicked', [operator, e2e, deploy]), 0);
 assert.equal(ruleCount('deploy-unclicked', [operator, click, operator, deploy]), 1, 'a new order needs a new click-through');
 assert.equal(ruleCount('deploy-unclicked', [operator, call('bash', { command: 'node ~/.pi/agent/bin/dentai-ship.mjs 196' })]), 0, 'merge without deploy');
 assert.equal(ruleCount('deploy-unclicked', [operator, call('bash', { command: 'pwsh -File scripts/release/deploy-web.ps1 -Commit abc' })]), 1);
});
test('suite-repeat flags a second full suite in one run, not focused tests or a new run', () => {
 const suite = call('bash', { command: 'cd ~/projetos/pi-optchat && npm test 2>&1 | tail -5' });
 const verify = call('bash', { command: 'npm run verify > /tmp/v.log 2>&1; echo rc=$?' });
 const focused = call('bash', { command: 'node --test test/heartbeat.test.ts' });
 assert.equal(ruleCount('suite-repeat', [operator, suite, verify]), 1);
 assert.equal(ruleCount('suite-repeat', [operator, suite, focused, focused]), 0, 'focused tests are the cheap check');
 assert.equal(ruleCount('suite-repeat', [operator, suite, operator, verify]), 0, 'a new order starts a new run');
 assert.equal(ruleCount('suite-repeat', [operator, call('bash', { command: 'node --test "test/*.test.ts"' }), suite]), 1);
});
test('ripwire-first flags the first source write of a run without ripwire before it, once', () => {
 const write = call('edit', { path: 'src/a.ts', edits: [{ oldText: 'a', newText: 'b' }] });
 const viaTool = call('ripwire', { root: '/r', action: 'task', query: 'x' });
 const viaCli = call('bash', { command: 'cd /r && ripwire task "x" --json' });
 assert.equal(ruleCount('ripwire-first', [operator, write, write]), 1);
 assert.equal(ruleCount('ripwire-first', [operator, viaTool, write]), 0);
 assert.equal(ruleCount('ripwire-first', [operator, viaCli, write]), 0);
 assert.equal(ruleCount('ripwire-first', [operator, write, operator, write]), 2, 'a new order starts a new run');
 assert.equal(ruleCount('ripwire-first', [operator, call('bash', { command: 'git status' })]), 0);
 const notCode = ['/tmp/note.ts', '/home/u/.optchat/profiles/p/heartbeat-queue.md', 'docs/readme.md'];
 for (const path of notCode) assert.equal(ruleCount('ripwire-first', [operator, call('write', { path, content: 'x' })]), 0, path);
 const notice = { type: 'custom_message', customType: 'optchat-report', timestamp: '2026-11-14T00:00:00Z', content: '[shell abc] finished' };
 assert.equal(ruleCount('ripwire-first', [operator, viaTool, notice, write]), 0, 'a shell or worker notice mid-run does not start a new run; the guard resets only on a new input');
});
test('ripwire-search flags the first recursive code grep of a run without ripwire before it, once', () => {
 const search = call('bash', { command: 'cd /r && grep -rn wakeRetry src' });
 const viaTool = call('ripwire', { root: '/r', action: 'search', query: 'wakeRetry' });
 assert.equal(ruleCount('ripwire-search', [operator, search, search]), 1);
 assert.equal(ruleCount('ripwire-search', [operator, viaTool, search]), 0);
 assert.equal(ruleCount('ripwire-search', [operator, search, operator, search]), 2, 'a new order starts a new run');
 assert.equal(ruleCount('ripwire-search', [operator, call('bash', { command: 'gh run view 1 --log | grep -n fail' })]), 0, 'filtering piped output is not a code search');
 assert.equal(ruleCount('ripwire-first', [operator, search, call('edit', { path: 'src/a.ts', edits: [] })]), 1, 'a code grep does not satisfy ripwire-first');
});
test('repeated-reply flags a final reply or send that repeats one already sent in the run, and resets on a new order', () => {
 const send = call('slack_send', { text: 'Mesclei o #192; o deploy ainda não foi verificado.' });
 const other = call('slack_send', { text: 'Outro assunto: o CI do #193 ficou verde nos seis jobs.' });
 const final = text('Mesclei o #192;  o deploy ainda não foi verificado.');
 assert.equal(ruleCount('repeated-reply', [operator, send, final]), 1);
 assert.equal(ruleCount('repeated-reply', [operator, send, send]), 1);
 assert.equal(ruleCount('repeated-reply', [operator, send, other, text('Feito.')]), 0);
 assert.equal(ruleCount('repeated-reply', [operator, send, operator, send]), 0, 'a new order starts a new run');
 assert.equal(ruleCount('repeated-reply', [operator, call('slack_send', { text: 'ok' }), call('slack_send', { text: 'ok' })]), 0, 'short texts are ignored');
});
test('retro-recap flags a retro DM citing more PRs than the run shipped, not one whose fixes it shipped', () => {
  const dm = call('slack_send', { text: 'Retro 21/11: release -> #186; tail rc -> #503; git am -> #508.' });
  const ship = call('bash', { command: 'node scripts/ship.mjs -m "fix" --all' });
  assert.equal(ruleCount('retro-recap', [operator, ship, dm]), 1, 'three cited, one shipped: a recap');
  assert.equal(ruleCount('retro-recap', [operator, ship, ship, ship, dm]), 0);
  assert.equal(ruleCount('retro-recap', [operator, ship, ship, ship, operator, dm]), 1, 'a new order starts a new run');
  assert.equal(ruleCount('retro-recap', [operator, call('bash', { command: 'node scripts/ship.mjs --dry-run -m x' }), dm]), 1, 'a dry run ships nothing');
  assert.equal(ruleCount('retro-recap', [operator, call('slack_send', { text: 'Mesclei #186 e #503.' })]), 0, 'not a retro');
});

test('the scan script prints bare JSON with --json, so a caller can parse it', async () => {
  const { execFileSync } = await import('node:child_process');
  const home = mkdtempSync(join(tmpdir(), 'scan-json-'));
  mkdirSync(join(home, '.pi', 'agent', 'sessions'), { recursive: true });
  try {
    const out = execFileSync(process.execPath, ['--experimental-transform-types', '--no-warnings', 'scripts/correction-scan.mjs', '--since', '1d', '--json'],
      { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
    assert.ok(Array.isArray(JSON.parse(out)));
  } finally { rmSync(home, { recursive: true, force: true }); }
});
test('overdue-in-wake flags a wake that ends with an overdue commitment still open, not one that closed or narrowed it (24/11 22:24)', () => {
 const rule = rules.find(r => r.id === 'overdue-in-wake')!; assert.ok(rule);
 const count = (events: object[]) => {
  const dir = mkdtempSync(join(tmpdir(), 'overdue-'));
  try {
   writeFileSync(join(dir, 'session.jsonl'), events.map(e => JSON.stringify(e)).join(String.fromCharCode(10)));
   return scanCorrections(dir, Date.parse('2026-11-14'), Date.parse('2026-11-15')).find(r => r.id === 'overdue-in-wake')!.count;
  } finally { rmSync(dir, { recursive: true, force: true }); }
 };
 for (const bad of ['Abri a PR #97. Pendente: c_3fcb54 segue atrasado.', 'Merged #585. Open: c_3fcb54 overdue.', 'Feito o radar; a entrega da manhã continua atrasada (c_3fcb54).'])
  assert.equal(count([wakePrompt, text(bad)]), 1, bad);
 assert.equal(count([wakePrompt, text('Fechei o c_3fcb54 com o print da Home e o reload verificados.')]), 0, 'closed');
 assert.equal(count([operator, text('c_3fcb54 segue atrasado.')]), 0, 'not a wake');
});

const userSays = (s: string) => ({ type: 'message', timestamp: '2026-11-14T00:00:00Z', message: { role: 'user', content: [{ type: 'text', text: s }] } });
const MORE_ASK = 'pode fazer todos os 5 itens e até mesmo mais... ambição, queremos mais';
test('more-means-more flags a final reply that reports only the listed count after he asked for more', () => {
 const rule = rules.find(r => r.id === 'more-means-more')!; assert.ok(rule);
 const more = { active: false, directWork: 0, more: true };
 for (const s of ['Feito: os 5 itens estão no ar.', 'Fiz os cinco itens que listei.', 'Todos os 5 itens concluídos e validados.']) assert.equal(detect(rule, text(s), more), true, s);
 assert.equal(detect(rule, call('slack_send', { text: 'Terminei os 5 itens.' }), more), true);
 for (const s of ['Fiz os 5 itens e além disso o item 6 (cache).', 'Os 5 itens mais 2 extras: cache e log.', 'Os 5 itens +3 adicionais.', 'Entreguei os 5 itens e mais um a mais: o painel.', 'Fiz os 5 itens e mais 2: cache e log.', 'Fiz os 5 itens e mais um: o painel.', 'Fiz os 5 itens, mais 2 melhorias: cache e log.', 'Fiz os 5 itens, mais um item: o painel.']) assert.equal(detect(rule, text(s), more), false, s);
 for (const s of ['Fiz os 5 itens; mais um teste passou.', 'Fiz os 5 itens com mais 3 commits no main.', 'Os 5 itens estão no ar, mais 2 reviews pendentes.']) assert.equal(detect(rule, text(s), more), true, s);
 assert.equal(detect(rule, call('slack_send', { text: 'Terminei os 5 itens e 2 extras.' }), more), false);
 assert.equal(detect(rule, text('Feito: os 5 itens estão no ar.')), false);
 assert.equal(detect(rule, text('Feito: os 5 itens estão no ar.'), { active: false, directWork: 0, more: false }), false);
});
test('more-means-more reads the flag from his latest message and clears it on the next one', () => {
 const done = text('Feito: os 5 itens estão no ar.');
 assert.equal(ruleCount('more-means-more', [userSays(MORE_ASK), done]), 1);
 assert.equal(ruleCount('more-means-more', [userSays(MORE_ASK), call('bash', { command: 'echo ok' }), done]), 1);
 assert.equal(ruleCount('more-means-more', [userSays(MORE_ASK), userSays('pode fazer os 5 itens'), done]), 0);
 assert.equal(ruleCount('more-means-more', [userSays('pode fazer os 5 itens'), done]), 0);
 assert.equal(ruleCount('more-means-more', [userSays(MORE_ASK), text('Fiz os 5 itens e além disso mais 2 extras.')]), 0);
 for (const ask of ['cadê o mais?', 'Queremos mais!', 'pode fazer os 5 e até mesmo mais']) assert.equal(ruleCount('more-means-more', [userSays(ask), done]), 1, ask);
 for (const ask of ['além disso, corrija o log', 'faz mais um teste desse', 'faz mais isso']) assert.equal(ruleCount('more-means-more', [userSays(ask), done]), 0, ask);
});
test('more-means-more flag survives every pacing state change until his next message', () => {
 const done = text('Feito: os 5 itens estão no ar.');
 const spawned = call('spawn', { kind: 'code', task: 'x' });
 const heartbeat = { type: 'custom_message', customType: 'optchat-report', timestamp: '2026-11-14T00:00:00Z', content: '[OptChat heartbeat] idle' };
 const quotaTight = 'A quota está acabando, delegando aos workers.';
 for (const [name, between] of [['pacing ended', [text('Quota pacing ended.')]], ['pacing off', [text('Quota pacing off.')]], ['pacing active', [text(quotaTight)]], ['delegation', [spawned]], ['report', [{ type: 'custom_message', customType: 'optchat-report', timestamp: '2026-11-14T00:00:00Z', content: 'worker done' }]], ['heartbeat', [heartbeat]]] as const) {
  assert.equal(ruleCount('more-means-more', [userSays(MORE_ASK), ...between, done]), 1, name);
 }
 assert.equal(ruleCount('more-means-more', [userSays(MORE_ASK + ' e use os workers porque a quota está acabando'), done]), 1, 'pacing set by the same message');
 assert.equal(ruleCount('more-means-more', [userSays('Quota pacing off. ' + MORE_ASK), done]), 1, 'pacing reset by the same message');
});
function wakeRuleCount(id: string, events: object[]): number {
 const dir = mkdtempSync(join(tmpdir(), 'wake-rule-'));
 try {
  writeFileSync(join(dir, 'session.jsonl'), events.map(e => JSON.stringify(e)).join(String.fromCharCode(10)));
  return scanCorrections(dir, Date.parse('2026-11-14'), Date.parse('2026-11-15')).find(r => r.id === id)!.count;
 } finally { rmSync(dir, { recursive: true, force: true }); }
}
test('wake-parked-route flags a wake that parks a mission until a tool limit lifts (27/12: "porque a missao em aberto travou?")', () => {
 for (const bad of ['Flow nº30 ainda no limite de uso. Retomo 30–48 quando o limite do Flow liberar.', 'As 30 a 48 esperam o limite do Flow voltar.', 'Items 30-48 wait until the Flow usage limit lifts.', 'Troquei o Flow pelo Gemini nas 30-40, mas retomo as 41-48 quando o limite do Flow liberar.'])
  assert.equal(wakeRuleCount('wake-parked-route', [wakePrompt, text(bad)]), 1, bad);
 assert.equal(wakeRuleCount('wake-parked-route', [wakePrompt, text('O Flow bateu no limite de uso; troquei para o Gemini e gerei as 30 a 48.')]), 0, 'switching routes is the fix');
 assert.equal(wakeRuleCount('wake-parked-route', [wakePrompt, text('Mudei para o Gemini e gerei as 30-48 sem esperar o limite do Flow liberar.')]), 0, 'a report that already switched route');
 assert.equal(wakeRuleCount('wake-parked-route', [wakePrompt, text('Quando o limite de gastos voltar ao normal, aviso no Slack.')]), 0, 'a spending limit is not a tool route');
 assert.equal(wakeRuleCount('wake-parked-route', [wakePrompt, text('Quando o limite de tokens voltar a caber, resumo o log.')]), 0, 'a text-size limit is not a tool route');
 assert.equal(wakeRuleCount('wake-parked-route', [text('Retomo quando o limite do Flow liberar.')]), 0, 'only wake runs count');
});
