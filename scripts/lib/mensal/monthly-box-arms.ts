/**
 * scripts/lib/mensal/monthly-box-arms.ts (#16336)
 *
 * A troca automática do box vencido re-renderiza só o `cloudflare-preview.html`;
 * com teste A/B (`_internal/ab-test.json`) as campanhas `-VA`/`-VB` enviam os
 * HTMLs dos braços. Aqui o bloco do box novo, lido do preview recém-renderizado,
 * entra no lugar do bloco antigo de cada braço. Braço que não pôde ser trocado
 * vira `ATENCAO` e segue avisado nos envios seguintes até o arquivo mudar (a
 * troca do HTML principal não se repete). Nunca lança.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { writeFileAtomic } from "../atomic-write.ts";
import { readClariceAbTest, type VariantArm } from "../clarice-ab-test.ts";
import { htmlDivulgacaoBoxes, normalizeKnownUrl, type HtmlBlock } from "./monthly-render.ts";
import { boxHasLink } from "./monthly-segundo-box.ts";

export type BoxSlot = "produto" | "segundo";

/** Registro em `data/monthly/{ciclo}/_internal/` dos braços que não receberam o box novo. */
export const ARM_PENDING_FILE = "box-ab-pendente.json";

interface PendingArm {
  arm: VariantArm;
  path: string;
  sha: string;
}

type Pending = Partial<Record<BoxSlot, PendingArm[]>>;

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

/** O render pode reescrever o link do box (`normalizeKnownUrl`): valem as duas formas. */
function carries(html: string, link: string): boolean {
  return boxHasLink(html, link) || boxHasLink(html, normalizeKnownUrl(link).split(/[?#]/)[0]);
}

const readPending = (file: string): Pending => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Pending) : {});

function writePending(file: string, slot: BoxSlot, arms: PendingArm[]): void {
  const all = readPending(file);
  if (arms.length) all[slot] = arms;
  else delete all[slot];
  if (Object.keys(all).length) writeFileAtomic(file, JSON.stringify(all, null, 2) + "\n");
  else rmSync(file, { force: true });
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
  try {
    const ab = readClariceAbTest(o.monthlyDir);
    if (!ab) return null;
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
      const old = o.oldLink ? blocks.filter((b) => carries(b.html, o.oldLink!)) : [];
      if (!fresh || old.length === 0) {
        const hasOld = !!o.oldLink && carries(html, o.oldLink);
        // Sem localizar o box, não há como saber que o braço está em dia: fica pendente.
        stale.push({ arm, path, sha: sha(html) });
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
        stale.push({ arm: p.arm, path: p.path, sha: sha(p.before) });
        problems.push(`${name} NAO recebeu o box novo (${(e as Error).message})`);
      }
    }
    writePending(pendingFile, o.slot, stale);
    if (!problems.length) return null;
    return `${head}: ${problems.join("; ")}. O HTML principal já leva o box novo; conferir os braços à mão antes do envio.`;
  } catch (e) {
    return `${head}: não foi possível conferir nem trocar (${(e as Error).message}); os braços podem sair com o box antigo, conferir à mão antes do envio.`;
  }
}

/** Aviso repetido enquanto um braço que não recebeu o box novo não muda. */
export function pendingBoxArmsWarning(monthlyDir: string, slot: BoxSlot): string | null {
  try {
    const list = readPending(join(monthlyDir, "_internal", ARM_PENDING_FILE))[slot] ?? [];
    if (!list.length || !readClariceAbTest(monthlyDir)) return null;
    const same = list.filter((p) => existsSync(p.path) && sha(readFileSync(p.path, "utf8")) === p.sha);
    if (!same.length) return null;
    const names = same.map((p) => `braço ${p.arm.toUpperCase()} (${basename(p.path)})`).join(", ");
    return `ATENCAO: ${slotName[slot]} nos braços do teste A/B: ${names} não recebeu o box novo e pode sair com o antigo; conferir à mão antes do envio.`;
  } catch (e) {
    return `ATENCAO: ${slotName[slot]}: pendência dos braços do teste A/B ilegível (${(e as Error).message}); conferir os braços à mão.`;
  }
}
