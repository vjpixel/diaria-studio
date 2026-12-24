/**
 * Ambiente para processo filho que roda `git` e cuja saída decide algo (#16748).
 *
 * No Git for Windows, `GIT_REDIRECT_{STDIN,STDOUT,STDERR}` troca os handles do
 * próprio `git`: com `GIT_REDIRECT_STDERR=2>&1`, erro e aviso saem no stdout e o
 * stderr vem vazio, então quem classifica pelo stderr não reconhece a recusa e
 * quem lê o stdout como dado lê o aviso junto. Não altera `process.env`.
 */
const GIT_REDIRECT_VARS = new Set(["GIT_REDIRECT_STDIN", "GIT_REDIRECT_STDOUT", "GIT_REDIRECT_STDERR"]);

export function gitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  // Nome de variável no Windows não distingue caixa, e a cópia perde essa regra.
  for (const key of Object.keys(out)) if (GIT_REDIRECT_VARS.has(key.toUpperCase())) delete out[key];
  return out;
}
