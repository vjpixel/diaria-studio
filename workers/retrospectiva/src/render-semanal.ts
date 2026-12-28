/**
 * workers/retrospectiva/src/render-semanal.ts (#16298)
 *
 * Telas do gate do Atualiza AI e do Claude em Dia. A edição chega pronta do KV
 * (`scripts/sync-semanais-apoio.ts`); aqui só o que vê quem não passou no gate.
 * Como no Manual de Bolso, não há trecho público.
 */
import { SEMANAIS, type SemanalProduto } from "../../../scripts/lib/shared/semanais-apoio.ts";
import { APOIASE_URL, shell } from "./render-manual.ts";

const APOIAR = `<p class="muted">Ainda não apoia? <a href="${APOIASE_URL}">Conheça o apoia.se da diar.ia.br</a>.</p>`;

function pagina(produto: SemanalProduto, corpo: string): string {
  return shell(`diar.ia.br — ${SEMANAIS[produto].nome}`, corpo);
}

/**
 * Sem identificação: form de e-mail (`enviaLink`: pede o link por `POST`,
 * #16508), ou "use o link do e-mail" sem envio e com o `?email=` desligado.
 */
export function renderSemanalEntrada(
  produto: SemanalProduto,
  data: string,
  aceitaEmail: boolean,
  enviaLink = false,
): string {
  const { nome, quem } = SEMANAIS[produto];
  const intro = `<h1>${nome}</h1>
    <p>O ${nome} é a recompensa de quem apoia a diar.ia.br ${quem}.`;
  if (!enviaLink && !aceitaEmail) {
    return pagina(produto, `${intro} Para abrir, use o link da sua página de apoiador.</p>${APOIAR}`);
  }
  return pagina(
    produto,
    `${intro} Digite o e-mail que você usa para apoiar${enviaLink ? " e mandamos o link de acesso para ele" : ""}:</p>
    <form method="${enviaLink ? "POST" : "GET"}" action="/${produto}/${data}">
      <input type="email" name="email" placeholder="seu@email.com" required />
      <button class="button" type="submit">${enviaLink ? "Receber o link" : "Abrir a edição"}</button>
    </form>${APOIAR}`,
  );
}

export function renderSemanalPaywall(produto: SemanalProduto, data: string): string {
  const { nome, quem } = SEMANAIS[produto];
  return pagina(
    produto,
    `<h1>O ${nome} é para quem apoia a diar.ia.br</h1>
    <p>Ele faz parte da recompensa de quem apoia ${quem}. Não encontramos um apoio ativo nesse nível para esse e-mail neste mês.</p>
    <p><a class="button" href="${APOIASE_URL}">Apoiar a diar.ia.br</a></p>
    <p class="muted">Já apoia e acha que isso é um erro? <a href="/${produto}/${data}?entrar=1">Entre com seu e-mail</a>.</p>`,
  );
}

export function renderSemanalNaoEncontrada(produto: SemanalProduto): string {
  return pagina(
    produto,
    `<h1>Edição não encontrada</h1>
    <p>Não há uma edição do ${SEMANAIS[produto].nome} neste endereço. Os links certos estão na sua página de apoiador.</p>`,
  );
}

export function renderSemanalIndisponivel(produto: SemanalProduto): string {
  return pagina(
    produto,
    `<h1>Edição indisponível no momento</h1>
    <p>Não conseguimos abrir o ${SEMANAIS[produto].nome} agora. Tente de novo em alguns minutos.</p>`,
  );
}
