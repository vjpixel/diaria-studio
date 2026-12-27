/**
 * Tempo de CPU da thread atual, em ms, para teto de custo em teste (#17215).
 *
 * Tempo de relógio estoura o teto sob carga sem o código ter ficado mais caro.
 * Só enxerga o trabalho desta thread: não serve para medir processo filho.
 */
export function cpuMs(): number {
  const { user, system } = (process.threadCpuUsage ?? process.cpuUsage)(); // threadCpuUsage falta antes do Node 22.19/23.9
  return (user + system) / 1000;
}
