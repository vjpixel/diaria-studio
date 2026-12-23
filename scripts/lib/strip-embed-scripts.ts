/**
 * strip-embed-scripts.ts (#16412)
 *
 * Tira das páginas de edição os `<script src>` de incorporação do TikTok e do X
 * que o HTML da Beehiiv carrega em toda página, com ou sem post incorporado.
 * Sem o marcador (`blockquote class="twitter-tweet"` e afins) o script não
 * mostra nada e só dá a um terceiro acesso à página (formulário de assinatura,
 * cookies legíveis) e a informação da visita.
 *
 * Decisão por provedor: página com post incorporado do X mantém o script do X
 * (e o do TikTok, sem marcador, sai).
 */

interface EmbedProvider {
  /** Classe no HTML que prova que há algo para o script mostrar. */
  marker: RegExp;
  /** A tag `<script src="...">...</script>` inteira do provedor. */
  scriptTag: RegExp;
}

function classMarker(classes: string): RegExp {
  return new RegExp(`class\\s*=\\s*(["'])(?:(?!\\1)[^>])*?(?<![\\w-])(?:${classes})(?![\\w-])`, "i");
}

function scriptTagFor(hosts: string): RegExp {
  return new RegExp(
    `<script\\b[^>]*?\\ssrc\\s*=\\s*(["'])(?:https?:)?//(?:[\\w-]+\\.)?(?:${hosts})/[^"'>]*\\1[^>]*>\\s*</script>`,
    "gi",
  );
}

const PROVIDERS: readonly EmbedProvider[] = [
  { marker: classMarker("tiktok-embed"), scriptTag: scriptTagFor("tiktok\\.com") },
  {
    marker: classMarker(
      "twitter-(?:tweet|timeline|video|moment|grid|share-button|follow-button|mention-button|hashtag-button|dm-button)",
    ),
    scriptTag: scriptTagFor("twitter\\.com|x\\.com"),
  },
];

/** Pura e idempotente: devolve o HTML sem as tags de incorporação sem uso.
 * Só a tag sai; nada em volta é tocado. */
export function stripUnusedEmbedScripts(html: string): string {
  let out = html;
  for (const { marker, scriptTag } of PROVIDERS) {
    if (marker.test(out)) continue;
    out = out.replace(scriptTag, "");
  }
  return out;
}
