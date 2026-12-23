/**
 * scripts/lib/shared/signup-policy.ts (#8548, #16560)
 *
 * Quem entra direto na lista, quem confirma o e-mail e quem é barrado.
 *
 * Decisão do editor (23/12/2026): cadastro novo entra sem confirmar o e-mail.
 * Medição que motivou: com o double opt-in ligado em 09/09/2026 (#7723), os
 * cadastros da Meta que seguem ativos caíram de 83% (05 a 09/09) para 38%
 * (17 a 24/09), e os do Google de 82% para 45%.
 *
 * Duas exceções, as duas medidas de 11 a 23/12/2026 cruzando o país do request
 * (analytics da Cloudflare) com o estado do assinante no Kit (#16560):
 *
 *   1. **Fora do Brasil, a confirmação continua.** De 232 cadastros de fora,
 *      189 nunca confirmaram, 16 voltaram e 10 viraram reclamação de spam:
 *      robô inscrevendo o e-mail de terceiros, um IP por cadastro (por isso o
 *      rate-limit por IP não pega).
 *   2. **Fora do Brasil E com Chrome de mais de um ano, é barrado.** 274 dos
 *      276 POSTs de fora vinham de Chrome 133 ou 134; no Brasil, nenhum. Sem
 *      isto o robô continua disparando e-mail de confirmação para quem não
 *      pediu.
 *
 * País ausente ou não resolvido conta como "fora": sem o sinal, o
 * comportamento é o de antes desta mudança (confirma), nunca lista aberta.
 */

/** Países cujo cadastro nasce `active`, sem e-mail de confirmação. */
export const DIRECT_SIGNUP_COUNTRIES: readonly string[] = ["BR"];

/** Para quem marcou o opt-in na tela aberta por um link assinado recebido no
 * próprio e-mail (posse provada): entra direto de qualquer país. */
export const PROVEN_EMAIL_COUNTRY = DIRECT_SIGNUP_COUNTRIES[0];

/** Maior versão do Chrome tratada como robô quando vem de fora do Brasil.
 * Em dezembro de 2026 a versão corrente é a 159; o robô usava 133 e 134. */
export const BOT_CHROME_MAX_MAJOR = 140;

/** País do visitante, em maiúsculas, ou `""` quando não dá para saber.
 * `XX` (desconhecido) e `T1` (Tor) da Cloudflare não são país. */
export function signupCountry(request: Request): string {
  // Com `cf` presente (todo request real no Worker), só ele vale: o cabeçalho
  // poderia vir do cliente. O cabeçalho serve a teste e ambiente local.
  const cf = (request as Request & { cf?: { country?: unknown } }).cf;
  const raw = cf
    ? (typeof cf.country === "string" ? cf.country : "")
    : request.headers.get("CF-IPCountry") ?? "";
  const country = raw.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(country) && country !== "XX" ? country : "";
}

/** `true` quando o cadastro deste país entra direto, sem confirmar o e-mail. */
export function isDirectSignupCountry(country: string | undefined): boolean {
  return !!country && DIRECT_SIGNUP_COUNTRIES.includes(country);
}

/** `true` para o padrão de robô do #16560. Só barra com o país CONHECIDO e
 * diferente do Brasil: na dúvida, o cadastro segue e confirma o e-mail. */
export function isBotSignup(request: Request): boolean {
  const country = signupCountry(request);
  if (!country || isDirectSignupCountry(country)) return false;
  const major = /Chrome\/(\d+)/.exec(request.headers.get("User-Agent") ?? "")?.[1];
  return major !== undefined && Number(major) <= BOT_CHROME_MAX_MAJOR;
}
