/** Rounds the Revisor gets per PR; from the last one on, its majors stay in the PR as notes and the merge goes ahead. */
export const REVISOR_MAX_ROUNDS = 3;

/** Line of the Revisor block that counts its rounds on this PR. */
export const REVISOR_ROUND = 'Rodada do Revisor: ';

/** The PR page says that the merge waits on the Revisor and what to do next; the findings alone read as notes. */
export const REVISOR_WAITING = '**⚠️ Aguardando correções do Revisor:** o auto-merge fica parado até corrigir os pontos abaixo e rodar `node scripts/ship.mjs --pr <n>` de novo.';
