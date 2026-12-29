/**
 * #17760 — o que os testes do acervo (`/archive` e nav) exigem agora. No job
 * `build` do `regen-home.yml` (`DIARIA_ARCHIVE_STRICT=1`) não há tolerância: ele
 * acabou de gerar, e o checkout raso não distingue a data da página da do índice.
 */
import { requiredEditionDay, resolveLastArchiveRegenTimestamp } from "../../scripts/lib/site-archive-index.ts";
import { brtDateString } from "../../scripts/lib/site-home-page.ts";

export function archiveRequirement(root: string, now: Date = new Date(), env: NodeJS.ProcessEnv = process.env) {
  const today = brtDateString(now);
  return env.DIARIA_ARCHIVE_STRICT === "1"
    ? { today, requiredDay: today, lastRegenAt: null }
    : { today, requiredDay: requiredEditionDay(now), lastRegenAt: resolveLastArchiveRegenTimestamp(root) };
}
