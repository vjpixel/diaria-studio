/**
 * scripts/lib/mensal/monthly-box-arms.ts (#16336)
 *
 * A troca automática do box vencido re-renderiza só o `cloudflare-preview.html`;
 * com teste A/B (`_internal/ab-test.json`) as campanhas `-VA`/`-VB` enviam os
 * HTMLs dos braços. Aqui o bloco do box novo, lido do preview recém-renderizado,
 * entra no lugar do bloco antigo de cada braço. Braço que não pôde ser trocado
 * vira `ATENCAO` e segue avisado nos envios seguintes até deixar de ter o link
 * antigo naquele slot (sem link para julgar: até o bloco do slot mudar) (#16354).
 * Conferência que falha fica registrada e é refeita no envio seguinte. Fim do
 * teste A/B limpa o registro. Nunca lança.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { writeFileAtomic } from "../atomic-write.ts";
import { readClariceAbTest, type VariantArm } from "../clarice-ab-test.ts";
import { htmlDivulgacaoBoxes, normalizeKnownUrl, type HtmlBlock } from "./monthly-render.ts";
import { boxHasLink } from "./monthly-segundo-box.ts";
import { PREVIEW_HTML_FILE } from "./monthly-preview-strict.ts";

export type BoxSlot = "produto" | "segundo";

/** Registro em `data/monthly/{ciclo}/_internal/` dos braços que não receberam o box novo. */
export const ARM_PENDING_FILE = "box-ab-pendente.json";

interface PendingArm {
  arm: VariantArm;
  path: string;
  /** Do trecho julgado (`region`); no formato antigo (sem `oldLinks`), do arquivo inteiro. */
  sha: string;
  /** Links antigos que o braço ainda leva; vazio = julgar pelo `sha`. */
  oldLinks?: string[];
  newLink?: string | null;
  /** O trecho julgado são os blocos do slot; senão, o HTML sem os blocos do outro slot. */
  inBlock?: boolean;
}

/** Os braços não puderam ser conferidos: a sincronização é refeita no envio seguinte. */
interface Unchecked {
  oldLinks: string[];
  newLink: string | null;
}

type Pending = Partial<Record<BoxSlot, PendingArm[] | Unchecked>>;

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

/** O render pode reescrever o link do box (`normalizeKnownUrl`): valem as duas formas. */
function carries(html: string, link: string): boolean {
  return boxHasLink(html, link) || boxHasLink(html, normalizeKnownUrl(link).split(/[?#]/)[0]);
}

function region(html: string, slot: BoxSlot, inBlock: boolean): string {
  const own = htmlDivulgacaoBoxes(html, slot);
  if (inBlock && own.length) return own.map((b) => b.html).join("\n");
  const others = htmlDivulgacaoBoxes(html, slot === "produto" ? "segundo" : "produto")
    .filter((o) => !own.some((b) => b.start === o.start));
  return others.reduceRight((rest, b) => rest.slice(0, b.start) + rest.slice(b.end), html);
}

function pendingArm(arm: VariantArm, path: string, html: string, slot: BoxSlot, oldLinks: string[], newLink: string | null): PendingArm {
  // Link igual ao novo não distingue o box antigo do novo.
  const distinct = oldLinks.filter((l) => !(newLink && carries(newLink, l)));
  const found = (inBlock: boolean) => distinct.filter((l) => carries(region(html, slot, inBlock), l));
  const hasBlocks = htmlDivulgacaoBoxes(html, slot).length > 0;
  let inBlock = hasBlocks;
  let links = found(inBlock);
  if (!links.length && found(false).length) [inBlock, links] = [false, found(false)];
  return { arm, path, newLink, oldLinks: links, inBlock, sha: sha(region(html, slot, inBlock)) };
}

function stillPending(p: PendingArm, html: string, slot: BoxSlot): boolean {
  if (!p.oldLinks) return sha(html) === p.sha;
  const scope = region(html, slot, !!p.inBlock);
  return p.oldLinks.length ? p.oldLinks.some((l) => carries(scope, l)) : sha(scope) === p.sha;
}

const readPending = (file: string): Pending => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Pending) : {});

function writePending(file: string, slot: BoxSlot, entry: PendingArm[] | Unchecked): void {
  const all = readPending(file);
  if (!Array.isArray(entry) || entry.length) all[slot] = entry;
  else delete all[slot];
  if (Object.keys(all).length) writeFileAtomic(file, JSON.stringify(all, null, 2) + "\n");
  else rmSync(file, { force: true });
}

/** Links antigos de uma troca anterior do mesmo slot que os braços ainda podem levar. */
function previousLinks(file: string, slot: BoxSlot): string[] {
  try {
    const prev = readPending(file)[slot];
    if (!prev) return [];
    return Array.isArray(prev) ? prev.flatMap((p) => p.oldLinks ?? []) : prev.oldLinks;
  } catch {
    return []; // ilegível não impede a troca; `writePending` lança e o aviso sai
  }
}

const slotName: Record<BoxSlot, string> = { produto: "box de produto", segundo: "segundo box" };

export interface SyncBoxArmsInput {
  monthlyDir: string;
  slot: BoxSlot;
  /** Preview principal já re-renderizado com o box novo. */
  mainHtmlPath: string;
  /** Link do box que saiu; `null` = desconhecido. */
  oldLink: string | null;
  /** Link do box que entrou. */
  newLink: string | null;
}

/** Leva o box novo aos braços. `null` = sem teste A/B ou braços em dia; senão a linha `ATENCAO`. */
export function syncBoxToAbArms(o: SyncBoxArmsInput): string | null {
  const head = `ATENCAO: ${slotName[o.slot]} nos braços do teste A/B`;
  const pendingFile = join(o.monthlyDir, "_internal", ARM_PENDING_FILE);
  let oldLinks = o.oldLink ? [o.oldLink] : [];
  try {
    oldLinks = [...new Set([...oldLinks, ...previousLinks(pendingFile, o.slot)])];
    const ab = readClariceAbTest(o.monthlyDir);
    if (!ab) {
      writePending(pendingFile, o.slot, []);
      return null;
    }
    const inSlot = (html: string): HtmlBlock[] => htmlDivulgacaoBoxes(html, o.slot);
    const main = existsSync(o.mainHtmlPath) ? readFileSync(o.mainHtmlPath, "utf8") : "";
    const fresh = o.newLink ? inSlot(main).find((b) => carries(b.html, o.newLink!)) : undefined;

    const problems: string[] = [];
    const stale: PendingArm[] = [];
    const planned: { arm: VariantArm; path: string; before: string; after: string }[] = [];
    for (const arm of ["a", "b"] as const) {
      const path = ab.arms[arm];
      const name = `braço ${arm.toUpperCase()} (${basename(path)})`;
      const html = readFileSync(path, "utf8");
      const blocks = inSlot(html);
      if (fresh && blocks.some((b) => b.html === fresh.html)) {
        planned.push({ arm, path, before: html, after: html });
        continue;
      }
      const old = blocks.filter((b) => oldLinks.some((l) => carries(b.html, l)));
      // Braço já acertado à mão: leva o link novo no slot e nenhum dos antigos.
      const distinct = oldLinks.filter((l) => !(o.newLink && carries(o.newLink, l)));
      const scope = region(html, o.slot, true);
      if (o.newLink && distinct.length && blocks.some((b) => carries(b.html, o.newLink!)) && !distinct.some((l) => carries(scope, l))) {
        planned.push({ arm, path, before: html, after: html });
        continue;
      }
      if (!fresh || old.length === 0) {
        const hasOld = oldLinks.some((l) => carries(html, l));
        // Sem localizar o box, não há como saber que o braço está em dia: fica pendente.
        stale.push(pendingArm(arm, path, html, o.slot, oldLinks, o.newLink));
        const reason = !fresh
          ? "o box novo não foi localizado no preview principal"
          : hasOld
            ? "o box antigo está fora do formato esperado"
            : "o box que saiu não foi localizado nele";
        problems.push(`${name} NAO recebeu o box novo (${reason})`);
        planned.push({ arm, path, before: html, after: html });
        continue;
      }
      let after = html;
      for (const b of [...old].reverse()) after = after.slice(0, b.start) + fresh.html + after.slice(b.end);
      planned.push({ arm, path, before: html, after });
    }

    // Braços iguais abortariam a rodada inteira (`assertArmsDiffer`): o teste é sobre este box.
    const identical = planned.length === 2 && planned[0].after === planned[1].after;
    for (const p of planned) {
      if (p.after === p.before) continue;
      const name = `braço ${p.arm.toUpperCase()} (${basename(p.path)})`;
      try {
        if (identical) throw new Error("os dois braços ficariam idênticos, o teste varia este box");
        writeFileAtomic(p.path, p.after);
      } catch (e) {
        stale.push(pendingArm(p.arm, p.path, p.before, o.slot, oldLinks, o.newLink));
        problems.push(`${name} NAO recebeu o box novo (${(e as Error).message})`);
      }
    }
    writePending(pendingFile, o.slot, stale);
    if (!problems.length) return null;
    return `${head}: ${problems.join("; ")}. O HTML principal já leva o box novo; conferir os braços à mão antes do envio.`;
  } catch (e) {
    let note = "";
    try {
      writePending(pendingFile, o.slot, { oldLinks, newLink: o.newLink });
    } catch (w) {
      note = ` A pendência NÃO foi registrada (${(w as Error).message}): este aviso não se repete.`;
    }
    return `${head}: não foi possível conferir nem trocar (${(e as Error).message}); os braços podem sair com o box antigo, conferir à mão antes do envio.${note}`;
  }
}

/**
 * Aviso repetido enquanto um braço segue com o box antigo. Conferência que tinha
 * falhado é refeita aqui. Braço resolvido e teste A/B encerrado saem do registro.
 */
export function pendingBoxArmsWarning(monthlyDir: string, slot: BoxSlot): string | null {
  try {
    const file = join(monthlyDir, "_internal", ARM_PENDING_FILE);
    const entry = readPending(file)[slot];
    if (!entry) return null;
    if (!Array.isArray(entry)) {
      const mainHtmlPath = join(monthlyDir, "_internal", PREVIEW_HTML_FILE);
      // Os links antigos vêm do próprio registro.
      return syncBoxToAbArms({ monthlyDir, slot, mainHtmlPath, oldLink: null, newLink: entry.newLink });
    }
    // Sem `ab-test.json` o teste acabou; inválido, ele lança e a pendência fica.
    const ab = readClariceAbTest(monthlyDir);
    const same = ab
      ? entry.filter((p) => existsSync(ab.arms[p.arm]) && stillPending(p, readFileSync(ab.arms[p.arm], "utf8"), slot))
      : [];
    if (same.length !== entry.length) writePending(file, slot, same);
    if (!ab || !same.length) return null;
    const names = same.map((p) => `braço ${p.arm.toUpperCase()} (${basename(ab.arms[p.arm])})`).join(", ");
    return `ATENCAO: ${slotName[slot]} nos braços do teste A/B: ${names} não recebeu o box novo e pode sair com o antigo; conferir à mão antes do envio.`;
  } catch (e) {
    return `ATENCAO: ${slotName[slot]} nos braços do teste A/B: não foi possível conferir a pendência (${(e as Error).message}); conferir os braços à mão.`;
  }
}
