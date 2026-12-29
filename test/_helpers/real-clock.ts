import { CLOCK_OFFSET_ENV, parseClockOffsetMs } from "../../scripts/lib/test-suite-preload.mjs";

/**
 * Agora, no relógio real, em ms (#17854). Para horário que quem compara é um
 * processo fora do relógio adiantado da suíte (#17822): bash `date`, python,
 * SQLite `now`. Entre processos Node, use `Date.now()`.
 */
export const realNowMs = (): number => Date.now() - parseClockOffsetMs(process.env[CLOCK_OFFSET_ENV]);
