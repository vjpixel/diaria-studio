/**
 * registrable-domain.ts (#5735)
 *
 * Extrai o domínio registrável (eTLD+1) de uma URL, sem dependência de uma
 * lista PSL completa — um sufixo-list mínimo dos padrões `.com.br`/`.co.uk`
 * de 2 níveis já cobertos pelo corpus de fontes do projeto basta (decisão
 * documentada na issue: "sem dependência nova de PSL se um sufixo-list
 * mínimo resolver o corpus real"). Usado por
 * `scripts/validate-domain-diversity.ts` pra aplicar o cap "no máximo 2 URLs
 * do mesmo domínio por edição" — `blog.openai.com` e `openai.com` precisam
 * cair no MESMO agrupamento (`openai.com`).
 *
 * Não confundir com `scripts/lib/paywalls.ts`/`scripts/lib/aggregators.ts`
 * (que fazem match de host exato ou por sufixo pra um propósito diferente —
 * bloquear/permitir, não agrupar).
 */

/**
 * Sufixos de 2º nível conhecidos onde o "domínio" de fato precisa de 3
 * labels (`example.co.uk`, não `co.uk`). Não é a lista completa —
 * cobre o `.br` inteiro e, dos demais country-codes, os mais comuns em fontes
 * de tecnologia/notícia; não pretende ser exaustiva como a Public Suffix List.
 * Se um domínio real escapar disso, adicionar aqui é o fix (não subir pra
 * dependência de PSL sem necessidade concreta — ver docstring do módulo).
 */
const TWO_LEVEL_SUFFIXES = new Set([
  // .br (#16223): TODAS as categorias (DPNs) do registro.br, copiadas em
  // 2026-12-22 de https://registro.br/dominio/categorias/ (a página é uma SPA:
  // os dados estão no bundle `Categorias-*.js` que ela carrega). Categoria
  // nova no registro.br entra aqui.
  // Genéricos
  "com.br", "net.br", "social.br", "xyz.br", "wiki.br", "etc.br",
  // Cultura
  "art.br", "rec.br", "tv.br", "am.br", "fm.br", "radio.br",
  // Educação
  "edu.br", "g12.br",
  // Entretenimento
  "bet.br", "esp.br", "flog.br", "qsl.br", "vlog.br",
  // Localidades
  "9guacu.br", "abc.br", "aju.br", "anani.br", "aparecida.br", "barueri.br",
  "belem.br", "bhz.br", "boavista.br", "bsb.br", "campinagrande.br",
  "campinas.br", "caxias.br", "contagem.br", "cuiaba.br", "curitiba.br",
  "feira.br", "floripa.br", "fortal.br", "foz.br", "goiania.br", "gru.br",
  "jab.br", "jampa.br", "jdf.br", "joinville.br", "londrina.br", "macapa.br",
  "maceio.br", "manaus.br", "maringa.br", "morena.br", "natal.br",
  "niteroi.br", "osasco.br", "palmas.br", "poa.br", "pvh.br", "recife.br",
  "ribeirao.br", "rio.br", "riobranco.br", "riopreto.br", "salvador.br",
  "sampa.br", "santamaria.br", "santoandre.br", "saobernardo.br",
  "saogonca.br", "sjc.br", "slz.br", "sorocaba.br", "the.br", "udi.br",
  "vix.br",
  // Negócios
  "eco.br", "log.br", "emp.br", "leilao.br", "agr.br", "far.br", "imb.br",
  "ind.br", "inf.br", "srv.br", "tmp.br", "tur.br", "psi.br", "b.br",
  // Pessoais
  "blog.br", "nom.br",
  // Poder público
  "gov.br", "mil.br", "def.br", "jus.br", "leg.br", "mp.br", "tc.br",
  // Profissões
  "adm.br", "adv.br", "arq.br", "ato.br", "bib.br", "bio.br", "bmd.br",
  "cim.br", "cng.br", "cnt.br", "coz.br", "des.br", "det.br", "ecn.br",
  "enf.br", "eng.br", "eti.br", "fnd.br", "fot.br", "fst.br", "geo.br",
  "ggf.br", "jor.br", "lel.br", "mat.br", "med.br", "mus.br", "not.br",
  "ntr.br", "odo.br", "ppg.br", "pro.br", "psc.br", "rep.br", "slg.br",
  "taxi.br", "teo.br", "trd.br", "vet.br", "zlg.br",
  // Tecnologia
  "api.br", "app.br", "dev.br", "ia.br", "seg.br", "tec.br",
  // Terceiro Setor
  "coop.br", "ong.br", "org.br",
  // Demais países
  "co.uk",
  "org.uk",
  "me.uk",
  "gov.uk",
  "ac.uk",
  "co.jp",
  "co.in",
  "com.au",
  "net.au",
  "org.au",
  "co.nz",
  "co.za",
  "co.id",
  "co.kr",
  "com.mx",
  "com.ar",
  "com.co",
  "com.pt",
]);

/**
 * Extrai o hostname de uma URL. Retorna `null` se a URL for inválida (o
 * caller decide o que fazer — `validate-domain-diversity.ts` ignora URLs
 * que não parseiam, mesma postura de `validate-domains.ts`).
 */
export function extractHostname(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Domínio registrável (eTLD+1) a partir de um hostname já normalizado
 * (minúsculo, sem protocolo/path). `blog.openai.com` → `openai.com`;
 * `www.example.co.uk` → `example.co.uk`; `openai.com` → `openai.com`
 * (idempotente); hostname de 1 label (`localhost`) → devolvido como está.
 * @pure
 */
export function registrableDomainFromHostname(hostname: string): string {
  const labels = hostname.split(".").filter(Boolean);
  if (labels.length <= 2) return labels.join(".");

  const lastTwo = labels.slice(-2).join(".");
  const takeLast = TWO_LEVEL_SUFFIXES.has(lastTwo) ? 3 : 2;
  return labels.slice(-takeLast).join(".");
}

/**
 * Domínio registrável (eTLD+1) direto de uma URL completa. `null` se a URL
 * não parsear. @pure (exceto pela chamada a `new URL`, que não tem efeito
 * colateral observável).
 */
export function registrableDomain(url: string): string | null {
  const hostname = extractHostname(url);
  if (!hostname) return null;
  return registrableDomainFromHostname(hostname);
}
