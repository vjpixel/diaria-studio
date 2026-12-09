/**
 * edition-date.ts (#15128)
 *
 * Fonte determinística da data default de edição (D+1 em America/Sao_Paulo)
 * para as skills `/diaria-*` que aceitam `AAMMDD` opcional.
 *
 * Por que existe: o agente que roda a skill só "sabe" a data do contexto, que
 * vem em UTC. Entre 21h e 00h BRT o dia UTC já virou, e "amanhã" calculado de
 * cabeça sai D+2 (sessão de 08/12/2026 ~21h BRT: ofereceu 261210 em vez de
 * 261209, e a edição inteira saiu com a data errada). A regra é: nunca somar
 * 1 à data do contexto; rodar este script.
 *
 * Uso:
 *   npx tsx scripts/edition-date.ts            # D+1 BRT, ex. "261209"
 *   npx tsx scripts/edition-date.ts --today    # hoje BRT
 *   npx tsx scripts/edition-date.ts --banner   # linha de banner do CLAUDE.md com o D+1
 *   npx tsx scripts/edition-date.ts --json     # { tomorrow, today, now_brt }
 *   --now ISO                                  # injeta o instante (teste/depuração)
 *
 * Exit 0 com a saída no stdout; exit 2 em argumento inválido.
 */
import { isMainModule } from "./lib/cli-args.ts";
import { BRT_TIMEZONE, nextEditionDate, todayEditionDate } from "./lib/next-edition-date.ts";

export type EditionDateMode = "tomorrow" | "today" | "banner" | "json";

export interface EditionDateArgs {
  mode: EditionDateMode;
  now: Date;
}

export function bannerFor(aammdd: string): string {
  return `Data não informada — assumindo ${aammdd} (D+1). Passe AAMMDD explicitamente para outra edição.`;
}

/** Hora local BRT legível (YYYY-MM-DD HH:mm), para o `--json`. */
function nowBrt(now: Date): string {
  const s = new Intl.DateTimeFormat("sv-SE", {
    timeZone: BRT_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(now);
  return s;
}

export function parseEditionDateArgs(
  argv: string[],
  defaultNow: Date = new Date(),
): EditionDateArgs | { error: string } {
  let mode: EditionDateMode = "tomorrow";
  let now = defaultNow;
  const modeFlags: Record<string, EditionDateMode> = {
    "--today": "today",
    "--banner": "banner",
    "--json": "json",
  };
  let modeSet = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a in modeFlags) {
      if (modeSet) return { error: `edition-date: só um de --today/--banner/--json por chamada` };
      mode = modeFlags[a];
      modeSet = true;
    } else if (a === "--now") {
      const v = argv[++i];
      const d = v ? new Date(v) : new Date(NaN);
      if (Number.isNaN(d.getTime())) return { error: `edition-date: --now exige ISO 8601 válido (recebido: ${v ?? "nada"})` };
      now = d;
    } else {
      return { error: `edition-date: argumento desconhecido: ${a}` };
    }
  }
  return { mode, now };
}

export function renderEditionDate(args: EditionDateArgs): string {
  const tomorrow = nextEditionDate(args.now);
  switch (args.mode) {
    case "tomorrow":
      return tomorrow;
    case "today":
      return todayEditionDate(args.now);
    case "banner":
      return bannerFor(tomorrow);
    case "json":
      return JSON.stringify({
        tomorrow,
        today: todayEditionDate(args.now),
        now_brt: nowBrt(args.now),
      });
  }
}

if (isMainModule(import.meta.url)) {
  const parsed = parseEditionDateArgs(process.argv.slice(2));
  if ("error" in parsed) {
    process.stderr.write(parsed.error + "\n");
    process.exit(2);
  }
  process.stdout.write(renderEditionDate(parsed) + "\n");
}
