/**
 * image-generator-availability.ts (#17260): "esta máquina consegue gerar as
 * imagens da edição?", respondido antes do primeiro spawn de
 * `run-edition-stages.ts`. É aviso, nunca bloqueio.
 *
 * A detecção é a do preflight de travas externas (`checkApiKeyLocks`); aqui só
 * se traduz o resultado. "Bloqueado" é por FORMATO, como lá: com o 4:5
 * configurado no Codex, o `agy` não é reserva dele (#16277), então Codex fora
 * com `agy` ok ainda derruba a Etapa 3.
 */

import {
  checkApiKeyLocks,
  formatRow,
  isBlockingLock,
  runAgyUsageStatus,
  readCodexAuthFreshness,
  runCodexLoginStatus,
  runCodexRefreshProbe,
  type ApiKeyLockOptions,
  type CodexStatusResult,
  type LockCheckResult,
} from "./preflight-external-locks.ts";
import { redactSecrets } from "./redact-secrets.ts";
import { isTestSuite } from "./test-context-guard.ts";

/** #17705: `agyNotice` acompanha qualquer status em que o `agy` respondeu ok. */
export type ImageGeneratorCheck = { agyNotice?: string } & (
  | { status: "ok" }
  | { status: "blocked"; blocking: LockCheckResult[]; available: string[] }
  | { status: "unverified"; reason: string }
  | { status: "paid_only"; detail: string; broken: LockCheckResult[] }
);

/**
 * Nunca lança: falha da verificação vira `unverified`, jamais `ok`. O
 * preflight lê timeout/erro de execução de `codex login status` e `agy usage`
 * como indisponível; aqui isso não vira alarme. Só ENOENT prova ausência.
 *
 * Na suíte de testes, sem nenhum executor injetado, nada é chamado.
 */
export function checkImageGenerators(opts: ApiKeyLockOptions = {}): ImageGeneratorCheck {
  const injected = opts.runCodexStatus || opts.runAgyUsage || opts.runCodexProbe || opts.readCodexAuth;
  if (!injected && isTestSuite()) {
    return { status: "unverified", reason: "contexto de teste sem executor injetado — nada foi chamado (#16506)" };
  }
  const failed = new Set<"codex" | "agy">();
  // Guarda a 1ª resposta: a 2ª passada reusa, sem chamar a CLI de novo.
  const once = <T>(run: () => T): (() => T) => {
    let cached: { value: T } | undefined;
    return () => (cached ??= { value: run() }).value;
  };
  const watch = (cli: "codex" | "agy", run: () => CodexStatusResult) =>
    once(() => {
      const r = run();
      if (r.error && (r.error as { code?: string }).code !== "ENOENT") failed.add(cli);
      return r;
    });
  const runCodexStatus = watch("codex", opts.runCodexStatus ?? (() => runCodexLoginStatus()));
  const runAgyUsage = watch("agy", opts.runAgyUsage ?? (() => runAgyUsageStatus()));
  const shared = {
    ...opts,
    readCodexAuth: once(opts.readCodexAuth ?? (() => readCodexAuthFreshness())),
    runCodexProbe: once(opts.runCodexProbe ?? (() => runCodexRefreshProbe())),
  };
  let agyNotice: string | undefined;
  const withNotice = (check: ImageGeneratorCheck): ImageGeneratorCheck => (agyNotice ? { ...check, agyNotice } : check);
  try {
    const locks = checkApiKeyLocks({ ...shared, runCodexStatus, runAgyUsage });
    agyNotice = locks.find((l) => l.agy_notice)?.agy_notice;
    // Só é certo o bloqueio que sobra supondo ok quem não respondeu: o
    // `blocks_stages` de um gerador depende do estado do outro.
    const certain =
      failed.size === 0
        ? locks
        : checkApiKeyLocks({
            ...shared,
            runCodexStatus: failed.has("codex") ? () => ({ status: 0, stdout: "Logged in using ChatGPT" }) : runCodexStatus,
            readCodexAuth: failed.has("codex") ? () => ({ kind: "fresh", detail: "suposto" }) : shared.readCodexAuth,
            runAgyUsage: failed.has("agy") ? () => ({ status: 0, stdout: "Limit Remaining" }) : runAgyUsage,
          });
    const blocking = certain.filter(isBlockingLock);
    if (blocking.length > 0) {
      return withNotice({ status: "blocked", blocking, available: locks.filter((l) => l.state === "ok").map((l) => l.dependency) });
    }
    // #17649: a geração roda, mas pagando.
    const paid = certain.find((l) => l.paid_only);
    if (paid) {
      return withNotice({ status: "paid_only", detail: paid.detail ?? paid.dependency, broken: certain.filter((l) => l.state !== "ok" && !l.paid_only) });
    }
    const unverified = locks.filter((l) => (l.state === "unchecked" && !l.paid_only) || isBlockingLock(l));
    if (unverified.length > 0) {
      const reason = unverified.map((l) => `${l.dependency}: ${l.detail ?? "sem detalhe"}`).join("; ");
      return withNotice({ status: "unverified", reason: redactSecrets(reason).slice(0, 600) });
    }
    return withNotice({ status: "ok" });
  } catch (e) {
    return withNotice({ status: "unverified", reason: redactSecrets((e as Error)?.message ?? String(e)).slice(0, 300) });
  }
}

/** Texto do aviso para a sessão, ou `null` quando não há o que avisar. */
export function formatImageGeneratorNotice(check: ImageGeneratorCheck, aammdd: string): string | null {
  const generator = formatGeneratorStatus(check, aammdd);
  // Linhas de `formatRow` podem já trazer o aviso de versão.
  const version = check.agyNotice && !generator?.includes(check.agyNotice) ? `AVISO (#17705): ${check.agyNotice}` : null;
  return [generator, version].filter(Boolean).join("\n") || null;
}

function formatGeneratorStatus(check: ImageGeneratorCheck, aammdd: string): string | null {
  if (check.status === "ok") return null;
  if (check.status === "unverified") {
    return (
      `AVISO (#17260): gerador de imagem NÃO VERIFICADO nesta máquina — ${check.reason}\n` +
      `  A Etapa 3 pode falhar. Conferir com \`npx tsx scripts/lib/preflight-external-locks.ts\`. As Etapas 1 e 2 seguem.`
    );
  }
  if (check.status === "paid_only") {
    return [
      `AVISO (#17649): gerador de imagem por assinatura indisponível nesta máquina — a geração vai usar a API paga do Google.`,
      `  ${check.detail}`,
      ...check.broken.map(formatRow),
    ].join("\n");
  }
  const stages = [...new Set(check.blocking.flatMap((l) => l.blocks_stages))].sort((a, b) => a - b);
  const eia = stages.includes(1) ? " (na Etapa 1 é a imagem do É IA?)" : "";
  return [
    `AVISO (#17260): sem gerador de imagem utilizável nesta máquina — a geração de imagem vai falhar na(s) Etapa(s) ${stages.join(" e ")}${eia}.`,
    ...check.blocking.map(formatRow),
    ...(check.available.length > 0
      ? [`  Disponível, mas não cobre todos os formatos desta config (ex.: com o card 4:5 no Codex, o agy não é reserva, #16277): ${check.available.join(", ")}.`]
      : []),
    `  O que fazer: instalar ou fazer login conforme a "Ação" acima, ou rodar a Etapa 3 em outra máquina ` +
      `(/diaria-3-imagens ${aammdd}). As Etapas 1 e 2 seguem.`,
  ].join("\n");
}
