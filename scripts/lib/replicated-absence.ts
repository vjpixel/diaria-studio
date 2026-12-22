/**
 * scripts/lib/replicated-absence.ts (#7083)
 *
 * ─── A classe de erro que este módulo existe pra fechar ─────────────────────
 *
 * `data/` é uma junction/symlink pra uma pasta sincronizada (Google Drive;
 * OneDrive até 11/11/2026, #12359), compartilhada entre máquinas (`300`, a
 * máquina do editor, etc.). Um arquivo escrito por uma task agendada roda
 * numa máquina EXECUTORA (ex: `300`) e chega em qualquer outra máquina só
 * depois de replicar via sync — com atraso, e ocasionalmente sem replicar de
 * jeito nenhum (#5548: serviço de sync morto; achado ainda mais estreito no
 * #7083: um arquivo ESPECÍFICO falhou em replicar mesmo com o sync geral
 * saudável — outros dotfiles de alarme chegaram normalmente na mesma janela).
 *
 * Duas sessões independentes, no mesmo turno (#7083), leram a AUSÊNCIA local
 * de `data/.session-registry-safebackup-alarm-issues.json` numa máquina que
 * NÃO executa a task e concluíram "o alarme nunca rodou" — quando na
 * verdade a task rodava normalmente todo dia em `300` (timer armado,
 * store de 15.714 bytes escrito no mesmo minuto da última execução). O erro:
 * tratar "não vejo o arquivo aqui" como equivalente a "o arquivo nunca foi
 * escrito", quando a pergunta certa ("esta task rodou?") só tem resposta
 * autoritativa na máquina que a executa.
 *
 * Por isso este módulo NUNCA promove uma ausência observada numa máquina
 * não-executora a "confirmada" — nem quando o sync geral parece saudável
 * (no #7083 ele estava, e o arquivo específico não replicou). O único caminho
 * pra confirmar não-execução é checar a MÁQUINA QUE EXECUTA.
 */

/**
 * - `"not-absent"`: `fileExists` era `true` — não há ausência pra classificar
 *   (uso incorreto do helper, tratado sem lançar).
 * - `"confirmed-absent-on-executing-machine"`: `isExecutingMachine` é `true`
 *   — não existe camada de replicação entre "a task escreveu" e "eu leio"
 *   nesse caso, então a ausência É prova de não-execução (ou de execução
 *   sem escrita, a distinção que a caller ainda precisa fazer via outros
 *   sinais, ex: log da própria task).
 * - `"inconclusive-non-executing-machine"`: checado numa máquina que NÃO
 *   executa a task — a ausência pode ser replicação atrasada/quebrada, não
 *   prova de não-execução. **Nunca** vira "confirmed" só por causa do
 *   canário fresco (ver docstring do módulo).
 */
export type ReplicatedAbsenceVerdict =
  | "not-absent"
  | "confirmed-absent-on-executing-machine"
  | "inconclusive-non-executing-machine";

export interface ReplicatedAbsenceInput {
  /** `true` quando esta checagem roda NA máquina que deveria ter executado
   * a task/escrito o arquivo investigado — sem camada de sync entre a
   * escrita e esta leitura. */
  isExecutingMachine: boolean;
  /** O arquivo/store investigado existe (do ponto de vista de quem chama)? */
  fileExists: boolean;
}

/**
 * Pura — classifica uma ausência de arquivo observada, distinguindo
 * "genuinamente nunca escrito" de "pode não ter replicado ainda". Ver
 * docstring do módulo pro incidente que motivou o desenho.
 */
export function classifyReplicatedAbsence(input: ReplicatedAbsenceInput): ReplicatedAbsenceVerdict {
  if (input.fileExists) return "not-absent";
  if (input.isExecutingMachine) return "confirmed-absent-on-executing-machine";
  return "inconclusive-non-executing-machine";
}

/** `true` só quando o veredito é prova real de não-execução — o único caso
 * em que é seguro afirmar "a task nunca rodou"/"o alarme está morto" a
 * partir da ausência observada. */
export function isConclusiveNonExecution(verdict: ReplicatedAbsenceVerdict): boolean {
  return verdict === "confirmed-absent-on-executing-machine";
}

/** Mensagem legível do veredito. */
export function explainReplicatedAbsenceVerdict(verdict: ReplicatedAbsenceVerdict): string {
  switch (verdict) {
    case "not-absent":
      return "Arquivo existe — não há ausência para classificar.";
    case "confirmed-absent-on-executing-machine":
      return (
        "Ausência confirmada na própria máquina executora — sem camada de replicação " +
        "entre a escrita e esta leitura, é seguro concluir que a task não escreveu o arquivo."
      );
    case "inconclusive-non-executing-machine":
      return (
        "Ausência observada numa máquina que NÃO executa a task — inconclusivo. " +
        "A ponta autoritativa pra responder 'esta task rodou?' é a máquina executora; " +
        "confirme lá (ex: `ls`/log/timer na máquina que roda a task) antes de concluir " +
        "'nunca rodou'."
      );
  }
}
