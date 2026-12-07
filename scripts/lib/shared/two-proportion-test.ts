/**
 * Teste de duas proporções do painel Clarice (z-test + poder estatístico).
 * Saiu de `clarice-abc-audience.ts` quando o teste A/B/C de assunto foi
 * removido do painel (#14710): seguem usando estas funções o teste de horário
 * (#5154, `aggregateHourTest` em `brevo-dashboard-sections-core.ts`) e o
 * experimento de CTA (`brevo-dashboard-experiment-cta.ts`). Sem I/O e
 * Workers-safe. Entra no bundle do Worker: listado no `paths:` de
 * `.github/workflows/deploy-brevo-dashboard.yml`.
 */

/** Resultado do teste de proporção (z-test) entre 2 braços — usado para o flag de significância. */
export interface ZTestResult {
  z: number;
  pValue: number;
}

/**
 * Aproximação de Abramowitz-Stegun pra função erro — sem dependência externa
 * (princípio "zero custo recorrente"/sem lib nova, CLAUDE.md). Erro máximo
 * ~1.5e-7, mais que suficiente pro flag de significância (p < 0.05).
 */
function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const t = 1 / (1 + p * ax);
  const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-ax * ax);
  return sign * y;
}

function normCdf(z: number): number {
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

/**
 * Teste de duas proporções (z-test) — compara a taxa de 2 braços (x1/n1 vs
 * x2/n2). Retorna o z-score e o p-value bicaudal. `n1`/`n2` = 0 → z=0/p=1
 * (indeterminado, tratado como não-significativo). #2976.
 */
export function twoProportionZTest(x1: number, n1: number, x2: number, n2: number): ZTestResult {
  if (n1 <= 0 || n2 <= 0) return { z: 0, pValue: 1 };
  const p1 = x1 / n1;
  const p2 = x2 / n2;
  const pooled = (x1 + x2) / (n1 + n2);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / n1 + 1 / n2));
  if (se === 0) return { z: 0, pValue: 1 };
  const z = (p1 - p2) / se;
  const pValue = 2 * (1 - normCdf(Math.abs(z)));
  return { z, pValue };
}

/** Limiar de significância padrão (p < 0.05). #2976 */
export const SIGNIFICANCE_ALPHA = 0.05;

// z-crítico bicaudal pra alpha=0.05 (SIGNIFICANCE_ALPHA) e z pro poder-alvo de
// 80% (convenção padrão pra cálculo de amostra/MDE) — constantes fixas em vez
// de reimplementar a normal inversa pro único uso abaixo.
const Z_ALPHA_005_TWO_SIDED = 1.9599639845400545;
const Z_BETA_POWER_80 = 0.8416212335729143;

/**
 * #4559: lift relativo MÍNIMO que um teste de duas proporções (x1/n1 vs
 * x2/n2) conseguiria detectar com 80% de poder a alpha=0.05, dado o tamanho
 * de amostra ATUAL dos 2 braços. Mesma assinatura de `twoProportionZTest`:
 * os dois são chamados em par no mesmo call site. Com contagem pequena, um
 * teste pode cruzar p<0.05 por acaso ou só ter poder pra detectar uma
 * diferença enorme; esta segunda leitura impede o "já dá pra concluir" sem
 * ressalva. `delta_min = (z_alpha/2 + z_beta) * se`, com o mesmo erro padrão
 * pooled do z-test, relativo à taxa pooled. `Infinity` quando a amostra é
 * degenerada (n<=0 ou taxa pooled <=0/>=1).
 */
export function minDetectableRelativeLift(x1: number, n1: number, x2: number, n2: number): number {
  if (!(n1 > 0) || !(n2 > 0)) return Infinity;
  const pooled = (x1 + x2) / (n1 + n2);
  if (!(pooled > 0) || pooled >= 1) return Infinity;
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / n1 + 1 / n2));
  const deltaMin = (Z_ALPHA_005_TWO_SIDED + Z_BETA_POWER_80) * se;
  return deltaMin / pooled;
}

/**
 * #4559: patamar acima do qual um resultado "significativo" (p<0.05) ainda
 * recebe a ressalva de poder baixo. Reusa o valor numérico 30% do protocolo
 * do CTA-01 (`ExperimentDefinition.liftThreshold`) como âncora prática; só a
 * ordem de grandeza é emprestada, não a métrica (o CTA-01 mede lift relativo
 * ao controle, aqui é relativo à taxa pooled dos 2 braços).
 */
export const LOW_POWER_MDE_THRESHOLD = 0.30;
