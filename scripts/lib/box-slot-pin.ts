/**
 * scripts/lib/box-slot-pin.ts (#9474, #5979/#9256)
 *
 * Pin/unpin de um box de divulgação num slot de `platform.config.json`
 * (`boxes_divulgacao.slot{N}` + `boxes_divulgacao_auto.pinned_slots`) e a
 * serialização cirúrgica do arquivo. Quem usa hoje é o box da Retrospectiva
 * (`update-retrospectiva-box.ts`, `/diaria-mensal-apoiadores`, slot 2).
 *
 * ## Pin last-writer-wins, unpin condicional ao dono (#9474)
 *
 *   - `pin: true` → o slot passa a apontar pro arquivo de quem publicou por
 *     último, sobrescrevendo o que estiver lá.
 *   - `pin: false` (`--unpin`) → só solta o slot (remove `N` de
 *     `pinned_slots`) se `boxes_divulgacao.slot{N}` AINDA aponta pro arquivo
 *     de quem pede. Se o slot foi trocado depois, o `--unpin` atrasado é
 *     no-op: nunca derruba o pin da outra caixa, o que a devolveria ao
 *     auto-select por cliques (#4626) e a tiraria do ar em silêncio.
 *
 * Em nenhum dos dois casos `boxes_divulgacao.slot{N}` é apagado no unpin: o
 * valor configurado volta a ser candidato normal do auto-select (#4626).
 *
 * **Troca manual do slot (#10174).** Se o editor tira a caixa pinada do slot à
 * mão (config ou painel Caixas, caso do PR #10172), o slot continua pinado no
 * arquivo novo, que é o efeito desejado. Mas o próximo `pin: true` (ciclo
 * seguinte) RETOMA o slot sozinho; quem quer manter a troca refaz à mão.
 * O `expires:` do header não impede essa retomada: ele só tira do ar uma caixa
 * vencida (o stitch a pula e o invariante `box-divulgacao-expiry` avisa no
 * Stage 2/4).
 *
 * Trade-off herdado do #6748: o slot 2 só existe no gap D2/D3 — em edição de
 * 2 destaques a caixa não aparece, mesmo pinada.
 */

export interface BoxesDivulgacaoConfig {
  boxes_divulgacao?: Record<string, unknown>;
  boxes_divulgacao_auto?: { enabled?: boolean; pinned_slots?: number[]; note?: string };
  [key: string]: unknown;
}

export interface PinBoxInput {
  slot: number;
  filename: string;
  pin: boolean;
}

/** Pura: `boxes_divulgacao.slot{N}` aponta hoje pro `filename`? */
export function isBoxSlotOwnedBy(config: BoxesDivulgacaoConfig, slot: number, filename: string): boolean {
  return config.boxes_divulgacao?.[`slot${slot}`] === filename;
}

/**
 * Pura/imutável: aplica pin/unpin. `pin: true` seta `boxes_divulgacao.slot{N}`
 * = filename (idempotente — sobrescreve sempre, last-writer-wins) e garante
 * `N` em `pinned_slots` (dedup + ordenado). `pin: false` (--unpin) só REMOVE
 * `N` de `pinned_slots` quando o slot ainda aponta pro `filename` (ver
 * docstring do módulo) — e nunca mexe em `boxes_divulgacao.slot{N}`.
 */
export function applyBoxPin(config: BoxesDivulgacaoConfig, input: PinBoxInput): BoxesDivulgacaoConfig {
  const slotKey = `slot${input.slot}`;
  const currentPinned = config.boxes_divulgacao_auto?.pinned_slots ?? [];

  if (!input.pin) {
    // #9474: unpin de quem não é mais dono do slot é no-op — a caixa que
    // assumiu depois continua pinada.
    if (!isBoxSlotOwnedBy(config, input.slot, input.filename)) return config;
    return {
      ...config,
      boxes_divulgacao_auto: {
        ...(config.boxes_divulgacao_auto ?? {}),
        pinned_slots: currentPinned.filter((s) => s !== input.slot),
      },
    };
  }

  const nextPinned = Array.from(new Set([...currentPinned, input.slot])).sort((a, b) => a - b);
  return {
    ...config,
    boxes_divulgacao: {
      ...(config.boxes_divulgacao ?? {}),
      [slotKey]: input.filename,
    },
    boxes_divulgacao_auto: {
      ...(config.boxes_divulgacao_auto ?? {}),
      pinned_slots: nextPinned,
    },
  };
}

/**
 * #9256 — serializa `nextConfig` preservando a formatação ORIGINAL do arquivo.
 *
 * `JSON.stringify(nextConfig, null, 2)` expandia todo array inline do
 * `platform.config.json` (dezenas de linhas não relacionadas no diff). Aqui a
 * troca é cirúrgica (#495): só a linha `"slot{N}": ...` dentro do objeto
 * `boxes_divulgacao` e a linha `"pinned_slots": [...]` dentro de
 * `boxes_divulgacao_auto` são substituídas. Validação de segurança: o texto
 * resultante precisa parsear para EXATAMENTE `nextConfig`; se a chave não
 * existir no texto (bootstrap) ou a validação falhar, cai no
 * `JSON.stringify` completo — correto, só mais ruidoso.
 */
export function serializeConfigSurgically(
  originalText: string,
  nextConfig: BoxesDivulgacaoConfig,
  slot: number,
): string {
  const fallback = JSON.stringify(nextConfig, null, 2) + "\n";
  let text = originalText;

  const replaceInBlock = (blockKey: string, innerKey: string, value: unknown): boolean => {
    const blockRe = new RegExp(`"${blockKey}"\\s*:\\s*\\{`);
    const m = blockRe.exec(text);
    if (!m) return false;
    const start = m.index + m[0].length;
    // fim do bloco: primeira "}" de fechamento respeitando strings/aninhamento
    let depth = 1;
    let inStr = false;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inStr) {
        if (c === "\\") i++;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === "{" || c === "[") depth++;
      else if (c === "}" || c === "]") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) return false;
    const block = text.slice(start, end);
    const keyRe = new RegExp(`("${innerKey}"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"|null|true|false|-?\\d+(?:\\.\\d+)?|\\[[^\\[\\]]*\\])`);
    const km = keyRe.exec(block);
    if (!km) return false;
    const rendered = Array.isArray(value) ? `[${value.map((v) => JSON.stringify(v)).join(", ")}]` : JSON.stringify(value);
    const newBlock = block.slice(0, km.index) + km[1] + rendered + block.slice(km.index + km[0].length);
    text = text.slice(0, start) + newBlock + text.slice(end);
    return true;
  };

  const slotKey = `slot${slot}`;
  const nextSlotValue = nextConfig.boxes_divulgacao?.[slotKey];
  let original: unknown;
  try {
    original = JSON.parse(originalText);
  } catch {
    return fallback;
  }
  const origSlotValue = (original as BoxesDivulgacaoConfig).boxes_divulgacao?.[slotKey];
  if (nextSlotValue !== origSlotValue) {
    if (!replaceInBlock("boxes_divulgacao", slotKey, nextSlotValue)) return fallback;
  }
  if (!replaceInBlock("boxes_divulgacao_auto", "pinned_slots", nextConfig.boxes_divulgacao_auto?.pinned_slots ?? [])) {
    return fallback;
  }
  try {
    if (JSON.stringify(JSON.parse(text)) !== JSON.stringify(nextConfig)) return fallback;
  } catch {
    return fallback;
  }
  return text;
}
