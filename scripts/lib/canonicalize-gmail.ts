/**
 * canonicalize-gmail.ts (#1969)
 *
 * Forma canônica de um endereço de e-mail pra MATCHING (não pra exibição).
 *
 * O Gmail ignora **pontos** no local-part e descarta o sufixo **`+tag`**:
 * `diaria.editor@gmail.com`, `diariaeditor@gmail.com` e
 * `diaria.editor+news@googlemail.com` são a MESMA caixa. A entrega não tem
 * problema (tudo cai no mesmo inbox), mas o matching por string no código
 * tratava as formas como diferentes — submissões endereçadas à forma com ponto
 * eram silenciosamente mal-contadas/mal-filtradas (caso real 260609).
 *
 * Regra (só pra gmail.com / googlemail.com):
 *   - lowercase + trim;
 *   - `canonicalizeGmail` recebe o endereço já extraído; o header `From`
 *     (`"Nome" <email>`) passa antes por `parseFromAddress`;
 *   - remove TODOS os pontos do local-part;
 *   - descarta o sufixo `+tag`;
 *   - normaliza o domínio googlemail.com → gmail.com (mesma caixa).
 *
 * Domínios não-Gmail: lowercase + trim apenas (pontos/+tags podem ser
 * significativos fora do Gmail — não mexer).
 */

// Exportado (#2863): findContactByEmail (clarice-db.ts) reusa este set pra
// decidir SE faz o scan de normalização Gmail — nunca reimplementar a lista.
export const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);
const EMAIL_TOKEN_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

const SINGLE_ADDRESS_RE = /^[^\s<>"(),;:@]+@[A-Za-z0-9.-]+\.[A-Za-z0-9-]*[A-Za-z0-9]$/;

/**
 * Teto do header lido. As regex daqui têm custo quadrático em entrada longa.
 * 2.000 é o dobro da linha máxima de e-mail (998, RFC 5322) e bem acima de um
 * endereço (254) com nome de exibição.
 */
export const MAX_FROM_LENGTH = 2000;

/** Header acima do teto: nunca confiável, lido só com busca linear. O endereço
 * do último `<...>` é mantido (e nunca sai vazio) para a revisão manual. */
function parseOversizedFrom(input: string): ParsedFrom {
  const open = input.lastIndexOf("<");
  const close = input.indexOf(">", open + 1);
  const inside = open >= 0 && close > open ? input.slice(open + 1, close).trim() : "";
  return { address: (inside || input.trim()).slice(0, MAX_FROM_LENGTH), untrusted: true };
}

export interface ParsedFrom {
  /** Endereço real (o do ÚLTIMO `<...>` fora de aspas e comentários). Sem
   * endereço reconhecível, a entrada trimada. */
  address: string;
  /** #16426: header ambíguo (mais de um endereço, outro endereço no nome de
   * exibição, aspas/colchetes sem fechar) — não decidir nada automático por
   * este remetente. */
  untrusted: boolean;
}

/** #16426: endereço com aspas, ou com mais de um `@`. */
const isUnusualAddress = (address: string) => address.includes('"') || address.split("@").length > 2;

/** Tira os comentários `(...)`, inclusive aninhados. Parêntese sem par fica. */
function stripComments(text: string): string {
  let out = text;
  let previous: string;
  do {
    previous = out;
    out = out.replace(/\([^()]*\)/g, " ");
  } while (out !== previous);
  return out.trim();
}

/** Alguma palavra com `@` (ou `＠`) que não seja o próprio endereço. */
function hasForeignAt(text: string, real: string): boolean {
  return text
    .split(/[\s,;:<>()[\]"]+/)
    .filter((w) => /[@＠]/.test(w))
    .some((w) => ![w, w.replace(/^['.]+|['.!?-]+$/g, "")].some((v) => canonicalizeGmail(v) === real));
}

/**
 * #16426: leitor único de endereço de um header `From`. O nome de exibição é
 * livre e vem antes do endereço, então o que está entre aspas ou parênteses
 * nunca é lido como endereço.
 */
export function parseFromAddress(from: string): ParsedFrom {
  const input = String(from ?? "");
  if (input.length > MAX_FROM_LENGTH) return parseOversizedFrom(input);
  const angles: string[] = [];
  let display = ""; // tudo fora de `<...>`, inclusive aspas e comentários
  let unquoted = ""; // só o que está fora de aspas, comentários e `<...>`
  let angle: string | null = null;
  let afterAngle = 0; // posição logo depois do último `>` que fechou um endereço
  let inQuote = false;
  let depth = 0;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (angle !== null) {
      if (c === ">") {
        angles.push(angle.trim());
        angle = null;
        afterAngle = i + 1;
        display += " ";
        unquoted += " ";
      } else angle += c;
      continue;
    }
    if ((inQuote || depth > 0) && c === "\\") {
      display += input[++i] ?? "";
      continue;
    }
    if (inQuote) {
      if (c === '"') inQuote = false;
      display += c === '"' ? " " : c;
      continue;
    }
    if (depth > 0) {
      if (c === "(") depth++;
      else if (c === ")") depth--;
      display += c === "(" || c === ")" ? " " : c;
      continue;
    }
    if (c === '"') inQuote = true;
    else if (c === "(") depth = 1;
    else if (c === "<") {
      angle = "";
      continue;
    } else {
      display += c;
      unquoted += c;
      continue;
    }
    display += " ";
    unquoted += " ";
  }

  let untrusted = false;
  if (inQuote || depth > 0 || angle !== null) {
    untrusted = true;
    angles.length = 0;
    for (const m of input.matchAll(/<([^<>]*)>/g)) angles.push(m[1].trim());
    display = input.replace(/<[^<>]*>/g, " ");
    unquoted = display;
  }

  if (angles.length > 0) {
    const address = angles[angles.length - 1];
    const real = canonicalizeGmail(address);
    untrusted =
      untrusted ||
      angles.length > 1 ||
      /[\s,;]/.test(address) ||
      isUnusualAddress(address) ||
      hasForeignAt(display, real) ||
      stripComments(input.slice(afterAngle)) !== "";
    return { address, untrusted };
  }
  // Sem `<>`, só é confiável a entrada que, sem comentários, é um endereço e
  // nada mais. Ele sai inteiro (ex: apóstrofo no local-part).
  const single = stripComments(input);
  if (SINGLE_ADDRESS_RE.test(single)) {
    return { address: single, untrusted: hasForeignAt(input.replace(single, " "), canonicalizeGmail(single)) };
  }
  // O resto, se tem `@`, nunca é confiável (o endereço é o melhor palpite para
  // quem só exibe). Sem `@` não há endereço em que confiar ou desconfiar.
  const bare = unquoted.match(EMAIL_TOKEN_RE) ?? input.match(EMAIL_TOKEN_RE);
  // Aspas coladas no `@`: o endereço sai inteiro, nunca o trecho de dentro.
  const address = (bare && !/"\s*@/.test(input) ? bare[0] : input).trim();
  return { address, untrusted: untrusted || /[@＠]/.test(input) };
}

/**
 * Extrai o e-mail de um header From (`"Nome" <email>` → `email`), ou o 1º token
 * que pareça e-mail numa string solta. Sem match → devolve a entrada trimada.
 * Quem decide algo automático pelo remetente usa `parseFromAddress`.
 */
export function extractEmail(from: string): string {
  return parseFromAddress(from).address;
}

/**
 * Forma canônica pra comparação (ver doc do módulo). Recebe um endereço JÁ
 * extraído e separa pelo último `@`, sem reinterpretar (#16426): quem tem um
 * header `From` chama `parseFromAddress` antes.
 */
export function canonicalizeGmail(address: string): string {
  const email = address.trim().toLowerCase();
  const at = email.lastIndexOf("@");
  if (at === -1) return email;
  const domain = email.slice(at + 1);
  if (!GMAIL_DOMAINS.has(domain)) return email;
  return `${email.slice(0, at).replace(/\+.*$/, "").replace(/\./g, "")}@gmail.com`;
}

/** `true` se os dois endereços são a mesma caixa (canonicalizados). */
export function gmailEquivalent(a: string, b: string): boolean {
  return canonicalizeGmail(a) === canonicalizeGmail(b);
}
