/** Execução de CLI externo com timeout que mata a árvore de processos. Usado pelo Codex e pelo agy. */
import { spawn, spawnSync } from 'node:child_process';

/**
 * #9097: mata a ÁRVORE de processos, não só o filho direto. `spawnSync` com
 * `timeout` matava só o processo direto — com `codex.cmd` (shell:true) só o
 * `cmd.exe`, e o wrapper npm no Linux pode não repassar o sinal; o neto
 * seguia vivo segurando os pipes e o timeout de 300s ficava ineficaz.
 * Windows: `taskkill /T /F /PID` (árvore, por PID — nunca /IM). POSIX: o filho
 * nasce líder de grupo (`detached: true`) e o grupo inteiro recebe SIGKILL.
 * `platform`/`killFn`/`execTaskkill` injetáveis para teste.
 */
export function killProcessTree(child, {
  platform = process.platform,
  killFn = process.kill,
  execTaskkill = (pid) => spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true }),
} = {}) {
  if (!child || !child.pid) return;
  if (platform === 'win32') {
    execTaskkill(child.pid);
    return;
  }
  try { killFn(-child.pid, 'SIGKILL'); } catch { /* grupo já morreu */ }
  try { child.kill('SIGKILL'); } catch { /* já morreu */ }
}

/**
 * Roda um comando assíncrono com timeout que mata a árvore inteira (#9097).
 * Resolve com o mesmo shape de `spawnSync` ({ status, stdout, stderr, error }),
 * `error.code === 'ETIMEDOUT'` no timeout — `generateWithCodex` não muda.
 */
export function runWithTreeKill(cmd, args, { cwd, input, timeoutMs, env, shell = false, spawnFn = spawn, killTree = killProcessTree, isDone }) {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawnFn(cmd, args, {
        cwd, env, shell, stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32', // POSIX: grupo próprio → kill(-pid)
        windowsHide: true,
      });
    } catch (error) {
      resolvePromise({ status: null, stdout: '', stderr: '', error });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ stdout, stderr, ...r });
    };
    const timer = setTimeout(() => {
      killTree(child);
      const error = Object.assign(new Error(`timeout após ${timeoutMs}ms`), { code: 'ETIMEDOUT' });
      finish({ status: null, error });
    }, timeoutMs);
    // Sem isto, um caractere acentuado partido entre dois pedaços vira U+FFFD.
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', (d) => {
      stdout += d;
      // #16273: destacado no Windows, o Codex termina o turno e o processo fica
      // preso num comando de shell que nunca volta. Turno completo = acabou.
      if (isDone?.(stdout) && !settled) {
        finish({ status: 0, error: undefined });
        killTree(child);
      }
    });
    child.stderr?.on('data', (d) => { stderr += d; });
    child.on('error', (error) => finish({ status: null, error }));
    child.on('close', (status, signal) => finish({ status, signal, error: undefined }));
    child.stdin?.on('error', () => { /* EPIPE se o filho morrer antes de ler */ });
    child.stdin?.end(input ?? '');
  });
}
