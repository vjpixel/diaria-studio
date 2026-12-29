#!/usr/bin/env tsx
/**
 * replace-linkedin-post.ts (#15610)
 *
 * Substitui um post do LinkedIn que JÁ SAIU (formato/texto errado), no lugar
 * do script avulso de 261214 (#15560/#15603). O `retract-social-destaque.ts`
 * (#12961) só cancela o que ainda está na fila; este cobre o que já disparou.
 *
 * Transação (scripts/lib/linkedin-post-replacement.ts): publica o substituto
 * pelo MESMO builder do publish-linkedin (documento → carrossel → imagem) com
 * chave idempotente própria (`linkedin-daily-replace:{AAMMDD}:um:main`),
 * confere o novo pela API, SÓ ENTÃO apaga o antigo e registra os dois URNs
 * (06-social-published.json + _internal/06-social-retracted.jsonl).
 *
 * O substituto só ganha URN depois de disparar (~4 min): a 1ª execução com
 * --confirm enfileira e termina em `awaiting_new_urn` (antigo intacto); a 2ª,
 * com `--new-urn urn:li:share:…`, retoma SEM re-enfileirar, confere e apaga.
 *
 * Escopo atual: só o 4º post (`um`); D1-D3 montam o texto inline no main() do
 * publish-linkedin e não têm builder reutilizável.
 *
 * Dry-run por padrão (sem rede, sem escrita). Precisa de LINKEDIN_ACCESS_TOKEN
 * para conferir/apagar.
 *
 * Uso:
 *   npx tsx scripts/replace-linkedin-post.ts --edition-dir DIR --destaque um [--old-urn URN] [--new-urn URN] [--confirm]
 *
 * Exit: 0 replaced/dry_run; 3 awaiting_new_urn (esperado na 1ª rodada); 1 parou antes de apagar ou falha; 2 uso inválido.
 */
import { loadProjectEnv } from "./lib/env-loader.ts";
loadProjectEnv();

import { appendFileSync, existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { readSocialPublished, rewriteSocialPosts, type PostEntry } from "./lib/social-published-store.ts";
import { resolveSocialWorkerToken, resolveSocialWorkerUrl } from "./lib/worker-queue-client.ts";
import { defaultLinkedInApiVersion } from "./lib/linkedin-personal.ts";
import { socialEntryKey } from "./lib/facebook-pages.ts";
import {
  deleteLinkedInPost,
  isPostUrn,
  replacementIdempotencyKey,
  runReplacement,
  verifyLinkedInPost,
} from "./lib/linkedin-post-replacement.ts";
import {
  buildUseMelhorLinkedInPost,
  defaultLinkedInPdfUploader,
  dispatchEntry,
  useMelhorLinkedInDocumentPlan,
  type ImageCacheFile,
  type LinkedInPdfUploaderConfig,
} from "./publish-linkedin.ts";
import { planUseMelhorDispatch } from "./lib/use-melhor-dispatch.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LEAD_MS = 4 * 60 * 1000;

/** URN do post antigo: `--old-urn`, ou campo da entry (`linkedin_post_urn`/`post_urn`/`urn`). */
export function resolveOldUrn(entry: PostEntry | undefined, flag: string | undefined): string | null {
  if (flag) return flag;
  if (!entry) return null;
  for (const k of ["linkedin_post_urn", "post_urn", "urn"]) {
    const v = (entry as Record<string, unknown>)[k];
    if (isPostUrn(v)) return v;
  }
  return null;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const { flags, values } = parseArgs(argv);
  const dirArg = values["edition-dir"];
  const destaque = values["destaque"];
  if (!dirArg || destaque !== "um") {
    console.error("uso: replace-linkedin-post.ts --edition-dir DIR --destaque um [--old-urn URN] [--new-urn URN] [--confirm]  (só 'um' por ora, #15610)");
    return 2;
  }
  const confirm = flags.has("confirm");
  const editionDir = resolve(dirArg);
  const editionDate = editionDir.replace(/[/\\]+$/, "").split(/[/\\]/).pop()!;
  const publishedPath = resolve(editionDir, "_internal", "06-social-published.json");
  if (!existsSync(publishedPath)) {
    console.error(`replace-linkedin-post: ${publishedPath} não existe`);
    return 2;
  }
  const posts = readSocialPublished(publishedPath).posts ?? [];
  const oldEntry = posts.find((p) => p.platform === "linkedin" && p.destaque === destaque && (p.subtype ?? "main") === "main");
  const key = replacementIdempotencyKey(editionDate, destaque);
  // Estado da substituição em curso, gravado ANTES do dispatch: o dispatchEntry faz upsert
  // na mesma chave da entry antiga e a sobrescreve (#15610 review).
  const statePath = resolve(editionDir, "_internal", `linkedin-replace-${destaque}.json`);
  const state = existsSync(statePath)
    ? (JSON.parse(readFileSync(statePath, "utf8")) as { old_urn: string; old_entry: PostEntry | null })
    : null;
  const alreadyPublished = state !== null;
  const origEntry = state ? state.old_entry : (oldEntry ?? null);
  if (!state && (oldEntry as Record<string, unknown> | undefined)?.replaces_urn !== undefined) {
    console.error("replace-linkedin-post: este post já é um substituto (replaces_urn) — nada a fazer.");
    return 2;
  }
  const oldUrn = state?.old_urn ?? resolveOldUrn(oldEntry, values["old-urn"]);
  if (!isPostUrn(oldUrn)) {
    console.error("replace-linkedin-post: URN do post antigo ausente no registro — passe --old-urn urn:li:share:…");
    return 2;
  }
  const newUrnFlag = values["new-urn"];
  if (newUrnFlag && !isPostUrn(newUrnFlag)) {
    console.error(`replace-linkedin-post: --new-urn inválido: ${newUrnFlag}`);
    return 2;
  }

  const config = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")) as Record<string, unknown>;
  const token = process.env.LINKEDIN_ACCESS_TOKEN ?? "";
  const version = process.env.LINKEDIN_API_VERSION || defaultLinkedInApiVersion(new Date());
  const workerUrl = resolveSocialWorkerUrl(config);
  const workerToken = resolveSocialWorkerToken();
  if (confirm && (!token || !workerUrl || !workerToken)) {
    console.error("replace-linkedin-post: LINKEDIN_ACCESS_TOKEN e DIARIA_LINKEDIN_CRON_URL/TOKEN são obrigatórios com --confirm — nada foi feito.");
    return 2;
  }

  const logPath = resolve(editionDir, "_internal", "06-social-retracted.jsonl");
  const result = await runReplacement(oldUrn, confirm, {
    alreadyPublished,
    publishReplacement: async () => {
      const socialMd = readFileSync(resolve(editionDir, "03-social.md"), "utf8").replace(/\r\n/g, "\n");
      const umPlan = planUseMelhorDispatch(editionDir, config);
      if (umPlan.status !== "ready") return { ok: false, reason: `plano do USE MELHOR não está ready (${umPlan.status})` };
      let images: Record<string, { url?: string }> | undefined;
      try {
        images = (JSON.parse(readFileSync(resolve(editionDir, "06-public-images.json"), "utf8")) as ImageCacheFile).images as typeof images;
      } catch {
        images = undefined;
      }
      const built = buildUseMelhorLinkedInPost({ socialMd, plan: umPlan, images });
      if (!built.ok) return { ok: false, reason: built.reason };
      const upload = defaultLinkedInPdfUploader(config as LinkedInPdfUploaderConfig);
      writeFileSync(statePath, JSON.stringify({ old_urn: oldUrn, old_entry: origEntry, key }, null, 2), "utf8");
      const entry = await dispatchEntry(
        {
          destaque,
          subtype: "main",
          text: built.text,
          imageUrl: built.imageUrl,
          scheduledAt: new Date(Date.now() + LEAD_MS).toISOString(),
          webhookTarget: "diaria",
          action: "post",
          // Substituto nunca cai no Make imediato (não publica documento e duplicaria).
          allowImmediateFallback: false,
          idempotencyKey: key,
          linkedInDocument: useMelhorLinkedInDocumentPlan({
            carouselUrls: built.carouselUrls,
            optOut: false,
            captionTitle: umPlan.captionTitle,
            editionDir,
            editionDate,
            upload,
          }),
        },
        { publishedPath, webhookUrl: "", workerUrl, workerToken, useWorkerForScheduled: true, editionDate, rootDir: ROOT },
      );
      if (entry.status !== "scheduled" && origEntry) {
        // dispatch falhou: devolve a entry antiga ao registro (o post antigo segue no ar).
        rewriteSocialPosts(publishedPath, (all) => all.map((p) => (socialEntryKey(p) === socialEntryKey(origEntry) ? origEntry : p)));
        try { unlinkSync(statePath); } catch { /* já ausente */ }
      }
      return entry.status === "scheduled" ? { ok: true } : { ok: false, reason: `dispatch: ${entry.status} ${entry.reason ?? ""}`.trim() };
    },
    resolveNewUrn: async () => newUrnFlag ?? null,
    verifyNew: (urn) => verifyLinkedInPost(urn, token, version),
    deleteOld: (urn) => deleteLinkedInPost(urn, token, version),
    record: ({ oldUrn: o, newUrn: n, deleteOutcome }) => {
      const at = new Date().toISOString();
      appendFileSync(logPath, JSON.stringify({ retracted_at: at, destaque, reason: "replaced", old_urn: o, new_urn: n, delete_outcome: deleteOutcome, entry: origEntry }) + "\n", "utf8");
      rewriteSocialPosts(publishedPath, (all) =>
        all.map((p) =>
          p.platform === "linkedin" && p.destaque === destaque && (p.subtype ?? "main") === "main" && socialEntryKey(p) === socialEntryKey(origEntry ?? p)
            ? { ...p, linkedin_post_urn: n, replaces_urn: o }
            : p,
        ),
      );
    },
  });

  console.log(JSON.stringify({ destaque, confirm, idempotency_key: key, ...result }, null, 2));
  if (result.status === "replaced") {
    try { unlinkSync(statePath); } catch { /* já ausente */ }
  }
  if (result.status === "awaiting_new_urn") return 3; // esperado ao fim da 1ª rodada
  return result.status === "replaced" || result.status === "dry_run" ? 0 : 1;
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "replace-linkedin-post.ts", ["confirm"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main().then((c) => (process.exitCode = c)).catch((e) => {
    console.error(`replace-linkedin-post: ${(e as Error).message}`);
    process.exitCode = 2;
  });
}
