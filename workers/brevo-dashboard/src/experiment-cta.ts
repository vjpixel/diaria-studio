// #13994: o módulo mora em scripts/lib/shared/brevo-dashboard-experiment-cta.ts
// (render do painel, compartilhado com o Studio); este arquivo só reexporta,
// para os imports do Worker e dos testes seguirem iguais.
export * from "../../../scripts/lib/shared/brevo-dashboard-experiment-cta.ts";
