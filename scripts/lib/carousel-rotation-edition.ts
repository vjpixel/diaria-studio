/**
 * carousel-rotation-edition.ts (#16644) — o plano de formatos do Instagram de uma
 * edição, lido do disco. Só leitura: a prévia das redes e o resumo do gate 4 usam
 * o mesmo cálculo que o `carrossel-rodizio.ts iniciar` grava depois do `sim`.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { buildPlan, readRotationConfig, rotationFor, type CarouselFormat, type RotationPlan } from "./carousel-rotation.ts";
import { approvedUrls } from "./narrative-carousel.ts";

export const ROTATION_PLAN = "_internal/carrossel/plano.json";

export const FORMAT_LABELS: Record<CarouselFormat, string> = {
  animado: "carrossel de vídeos",
  desenho: "carrossel desenhado",
  video: "vídeo único",
  atual: "carrossel de imagens",
};

/** `null` = fora do teste (rodízio desligado ou edição anterior ao início). Os itens seguem a ordem atual dos destaques. */
export function editionRotationPlan(editionDir: string, platformConfig: unknown): RotationPlan | null {
  const edicao = basename(resolve(editionDir));
  const cfg = readRotationConfig(platformConfig);
  if (!rotationFor(cfg, edicao, 0)) return null;
  const urls = approvedUrls(editionDir);
  const file = join(editionDir, ROTATION_PLAN);
  const previous = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as RotationPlan) : null;
  return buildPlan(edicao, urls, rotationFor(cfg, edicao, urls.length)!, previous);
}

/** Formato do destaque na prévia; `etapa` é a do `estado.json` da produção, ausente antes do `iniciar`. */
export interface PreviewFormat {
  formato: CarouselFormat;
  etapa?: string;
}

/**
 * Para a prévia: D1..D{n}, lendo o `platform.config.json` de `rootDir`.
 * Fail-soft: erro vai para o stderr e a prévia sai sem os rótulos.
 */
export function previewInstagramFormats(editionDir: string, rootDir: string): PreviewFormat[] | undefined {
  try {
    const config = JSON.parse(readFileSync(resolve(rootDir, "platform.config.json"), "utf8"));
    return editionRotationPlan(editionDir, config)?.itens.map(({ id, formato }) => {
      const file = join(editionDir, dirname(ROTATION_PLAN), id, "estado.json");
      const etapa = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { etapa?: string }).etapa : undefined;
      return { formato, etapa };
    });
  } catch (e) {
    console.error(`[carousel-rotation] #16644: formatos do Instagram indisponíveis na prévia: ${(e as Error).message}`);
    return undefined;
  }
}

/** Linha do resumo do gate 4; `""` fora do teste. */
export function rotationGateLine(plan: RotationPlan | null): string {
  if (!plan?.itens.length) return "";
  const formats = plan.itens.map((i, k) => `D${k + 1} ${FORMAT_LABELS[i.formato]}`).join(", ");
  return `Teste do Instagram: ${formats}. A produção começa no \`sim\`; aprovação no \`/diaria-carrossel\`.`;
}

const RESERVA = "o carrossel abaixo é a reserva e segue valendo nas outras redes.";
const STAGE_NOTES: Record<string, string> = {
  produzindo: `Em produção; ${RESERVA}`,
  pronto: `Pronto, aguarda aprovação no /diaria-carrossel; ${RESERVA}`,
  falhou: `A produção falhou; ${RESERVA}`,
  aprovado: "Aprovado: sai no Instagram no lugar do carrossel abaixo, que segue valendo nas outras redes.",
  recusado: "Recusado: o carrossel abaixo sai também no Instagram.",
};

/** Rótulo do Instagram de um destaque na prévia das redes. */
export function previewFormatNote({ formato, etapa }: PreviewFormat): string {
  const note = `Instagram (teste de formatos): ${FORMAT_LABELS[formato]}.`;
  if (formato === "atual") return note;
  return `${note} ${STAGE_NOTES[etapa ?? ""] ?? `Será produzido depois da aprovação; ${RESERVA}`}`;
}
