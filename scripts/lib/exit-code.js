import os from 'node:os';

/** #17783: falha que não autoriza a API paga (`noLastResort`), através do processo. */
export const EXIT_NO_LAST_RESORT = 75;

/** Exit do gerador: 128+N quando o CLI dele morreu por sinal (#17649), 75 quando a falha não autoriza a API, senão 1. */
export const exitCodeFor = (e) => {
  if (e?.signal && os.constants.signals[e.signal]) return 128 + os.constants.signals[e.signal];
  return e?.noLastResort ? EXIT_NO_LAST_RESORT : 1;
};
