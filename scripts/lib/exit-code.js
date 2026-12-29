import os from 'node:os';

/** Exit do gerador: 128+N quando o CLI dele morreu por sinal (#17649), senão 1. */
export const exitCodeFor = (e) => (e?.signal && os.constants.signals[e.signal] ? 128 + os.constants.signals[e.signal] : 1);
