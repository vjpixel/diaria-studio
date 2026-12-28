#!/usr/bin/env node
/**
 * scripts/apoiador-revogar.ts (#16386) — revoga os links de UMA pessoa sem
 * trocar o segredo de todo mundo. Sobe a época dela em `apoiadorepoca:` (KV
 * `POLL`) e apaga as entradas token → e-mail das épocas anteriores. Os links
 * novos saem na próxima rodada dos geradores.
 *
 *   npx tsx scripts/apoiador-revogar.ts            # dry-run: só lê
 *   npx tsx scripts/apoiador-revogar.ts --push
 *
 * O e-mail (o da conta no Kit) vem pela ENTRADA PADRÃO, nunca por argumento.
 * A saída não imprime e-mail nem token.
 *
 * Env: POLL_SECRET (e APOIADOR_TOKEN_SECRET, se em uso), CLOUDFLARE_ACCOUNT_ID,
 * CLOUDFLARE_WORKERS_TOKEN. Saída: 0 ok · 1 falha · 2 uso/guard, nada feito.
 */
import { createInterface } from "node:readline/promises";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { isMainModule } from "./lib/cli-args.ts";
import { deleteTextFromWorkerKV, getTextFromWorkerKV } from "./lib/cloudflare-kv-upload.ts";
import { resolveApoioPrefKvConfig } from "./lib/apoio-preferencias-store.ts";
import { readRetrospectivaNamespaceId } from "./lib/shared/retrospectiva-kv-namespaces.ts";
import {
  APOIADOR_EPOCA_KV_PREFIX,
  apoiadorEpocaKvKey,
  assertSegredoCoerente,
  defaultCredenciaisKv,
  parseEpoca,
  resolveApoiadorSecrets,
  type ApoiadorSecrets,
  type CredenciaisKv,
} from "./lib/apoiador-credenciais.ts";
import { chavesDeToken } from "./lib/apoiador-chaves.ts";

const USAGE = "uso: apoiador-revogar.ts [--dry-run | --push]  (o e-mail vem pela entrada padrão)";
const EMAIL_RE = /^[a-z0-9._+'-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

export interface NamespaceKv {
  get: (key: string) => Promise<string | null>;
  delete: (key: string) => Promise<void>;
}

export interface RevogarDeps {
  secrets: ApoiadorSecrets;
  /** Época e marca do segredo (KV `POLL`). */
  kv: CredenciaisKv;
  poll: NamespaceKv;
  allowlist: NamespaceKv;
  log: (line: string) => void;
  /** Injetáveis em teste. */
  esperar?: (ms: number) => Promise<void>;
  agora?: () => number;
}

const ESPERA_MS = 5_000;
/** A documentação do KV fala em 60 s "ou mais" para a escrita aparecer. */
const PRAZO_MS = 3 * 60_000;

/** `true` quando a listagem e a leitura já mostram a época nova. */
async function aguardarEpoca(deps: RevogarDeps, epocaKey: string, epoca: number): Promise<boolean> {
  const esperar = deps.esperar ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const agora = deps.agora ?? Date.now;
  // Prazo por relógio: o tempo das próprias chamadas ao KV conta.
  const fim = agora() + PRAZO_MS;
  while (agora() < fim) {
    let timer: NodeJS.Timeout | undefined;
    try {
      const [chaves, valor] = await Promise.race([
        Promise.all([deps.kv.list(APOIADOR_EPOCA_KV_PREFIX), deps.kv.get(epocaKey)]),
        // Chamada pendurada não segura o comando além do prazo.
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("prazo esgotado")), fim - agora());
        }),
      ]);
      if (chaves.includes(epocaKey) && valor === String(epoca)) return true;
    } catch (e) {
      deps.log(`aviso: conferência da época falhou (${erroSemDadoPessoal(e)}).`);
    } finally {
      clearTimeout(timer);
    }
    await esperar(ESPERA_MS);
  }
  return false;
}

export async function revogar(email: string, push: boolean, deps: RevogarDeps): Promise<number> {
  const { log } = deps;
  if (!deps.secrets.atual) {
    log("POLL_SECRET ausente; nada foi feito.");
    return 2;
  }
  await assertSegredoCoerente(deps.secrets, { kv: deps.kv });
  const epocaKey = await apoiadorEpocaKvKey(email);
  const epoca = parseEpoca(await deps.kv.get(epocaKey));
  const chaves = await chavesDeToken(deps.secrets, email, epoca);
  const namespaces = [
    ["POLL", deps.poll, chaves.poll],
    ["ALLOWLIST", deps.allowlist, chaves.allowlist],
  ] as const;

  let achadas = 0;
  const porTipo = new Map<string, number>();
  for (const [nome, ns, lista] of namespaces) {
    for (const key of lista) {
      if ((await ns.get(key)) === null) continue;
      achadas++;
      // Só o prefixo da chave: o resto é o token.
      const tipo = `${nome} ${key.slice(0, key.indexOf(":") + 1)}`;
      porTipo.set(tipo, (porTipo.get(tipo) ?? 0) + 1);
    }
  }
  log(`época atual ${epoca} → ${epoca + 1}. Entradas no KV que deixam de abrir: ${achadas}.`);
  for (const [tipo, n] of porTipo) log(`  ${tipo} ${n}`);
  if (achadas === 0 && epoca === 0) {
    // #16791: o registro pode já estar na listagem com a leitura ainda sem o valor.
    if ((await deps.kv.list(APOIADOR_EPOCA_KV_PREFIX)).includes(epocaKey)) {
      log("há uma revogação gravada para esse endereço, mas o KV ainda não mostra o valor. Nada a mais foi gravado agora: aguardar alguns minutos e repetir, sem rodar geradores antes.");
      return 1;
    }
    log("nenhum link encontrado para esse endereço (conferir a grafia e o e-mail do Kit); nada foi gravado nem apagado nesta execução.");
    log("Se você acabou de revogar, o KV ainda não mostra a época: aguardar alguns minutos e repetir, sem rodar geradores antes.");
    return 2;
  }
  if (!push) {
    log("dry-run (default): nada gravado nem apagado. Use --push para revogar.");
    return 0;
  }
  // A época primeiro: gerador que começar depois já deriva a nova. Um que já
  // estava rodando pode regravar; repetir apaga (todas as épocas anteriores).
  await deps.kv.put(epocaKey, String(epoca + 1));
  // Apaga tudo o que foi derivado, não só o que a leitura achou (KV é eventual).
  let falhas = 0;
  for (const [, ns, lista] of namespaces) {
    for (const key of lista) {
      try {
        await ns.delete(key);
      } catch (e) {
        falhas++;
        // A mensagem do cliente KV traz a chave (o token): só o status sai.
        log(`falha ao apagar uma entrada (HTTP ${/\((\d{3})\)/.exec((e as Error).message)?.[1] ?? "?"}).`);
      }
    }
  }
  log("aguardando a época nova aparecer no KV (até 3 min)...");
  const visivel = await aguardarEpoca(deps, epocaKey, epoca + 1);
  if (falhas > 0) log(`${falhas} entrada(s) NÃO apagada(s): rodar de novo.`);
  if (!visivel) {
    log("a época nova NÃO apareceu no KV dentro do prazo. NÃO rodar os geradores nem o envio agora: rodar este comando de novo.");
  }
  if (falhas > 0 || !visivel) return 1;
  log("revogado: a época nova já aparece no KV.");
  log("Links novos, se a pessoa segue apoiando: apoiador-tokens.ts, apoio-gate-tokens.ts e apoio-preferencias-tokens.ts, todos com --push.");
  log("Não revoga o link pedido no form da Retrospectiva (vale até 30 dias): ver docs/runbooks/poll-secret-rotation.md.");
  log("O voto_token não é reemitido numa votação aberta: a pessoa vota pela página do apoiador (link novo).");
  return 0;
}

function namespaceKv(kvNamespaceId: string): NamespaceKv {
  return {
    get: (key) => getTextFromWorkerKV(key, { kvNamespaceId }),
    delete: (key) => deleteTextFromWorkerKV(key, { kvNamespaceId }),
  };
}

async function readEmail(): Promise<string> {
  if (process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      return await rl.question("E-mail da pessoa: ");
    } finally {
      rl.close();
    }
  }
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

/** A mensagem de erro sem e-mail nem token. */
export function erroSemDadoPessoal(e: unknown): string {
  return (e as Error).message.replace(/[^\s'"]+@[^\s'"]+|[0-9a-f]{24,64}/gi, "***");
}

export async function main(argv: string[] = process.argv.slice(2), deps?: { input: string; revogar: RevogarDeps }): Promise<number> {
  const log = deps?.revogar.log ?? ((line: string) => console.log(line));
  const push = argv.includes("--push");
  // Argumento desconhecido nunca é ecoado: pode ser o próprio e-mail.
  if (argv.some((a) => a !== "--push" && a !== "--dry-run") || (push && argv.includes("--dry-run"))) {
    log(`argumento não aceito. ${USAGE}`);
    return 2;
  }
  if (!deps) loadProjectEnv();
  const email = (deps?.input ?? (await readEmail())).trim().toLowerCase();
  if (!EMAIL_RE.test(email)) {
    log("entrada sem um (e só um) e-mail válido; nada foi feito.");
    return 2;
  }
  return revogar(
    email,
    push,
    deps?.revogar ?? {
      secrets: resolveApoiadorSecrets(),
      kv: defaultCredenciaisKv(),
      poll: namespaceKv(resolveApoioPrefKvConfig().kvNamespaceId),
      allowlist: namespaceKv(readRetrospectivaNamespaceId("ALLOWLIST")),
      log,
    },
  );
}

if (isMainModule(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.error(`erro: ${erroSemDadoPessoal(e)}`);
      process.exitCode = 1;
    },
  );
}
