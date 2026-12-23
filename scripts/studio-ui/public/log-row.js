// log-row.js (#16368): linha de run-log montada como TEXTO. `message` e
// `agent` podem carregar conteúdo externo (título de feed, erro de API):
// nada aqui passa por innerHTML. Compartilhado por app.js e edicao.js.
const LEVELS = new Set(["info", "warn", "error"]);

export function buildLogRow(doc, event) {
  const level = event && LEVELS.has(event.level) ? event.level : "info";
  const row = doc.createElement("div");
  row.className = `log-row ${level}`;
  const lvl = doc.createElement("span");
  lvl.className = "lvl";
  lvl.textContent = level;
  const msg = doc.createElement("span");
  msg.className = "msg";
  const ts = event && event.timestamp ? new Date(event.timestamp).toLocaleTimeString("pt-BR") : "";
  msg.textContent = `[${ts}] ${event && event.agent ? event.agent + ": " : ""}${(event && event.message) || ""}`;
  row.appendChild(lvl);
  row.appendChild(msg);
  return row;
}
