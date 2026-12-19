-- Leads que chegam do app ady ("Falar com especialista") pela integração
-- POST /api/integracao/ady/leads (regra em src/lib/leadsDoAdy.ts).
--
-- NÃO roda sozinho: rodar uma vez com o dono do banco, depois de
-- 20261118_super_admin.sql. Pode rodar de novo sem problema (idempotente).
--
-- - Cada pedido do app vira uma linha aqui (id_externo = id do pedido no
--   ady, chave da idempotência: o mesmo pedido enviado de novo não duplica).
-- - O lead fica em teste7d_inscricoes, como qualquer cadastro: novo, ou o
--   que já tem o mesmo e-mail (aí o pedido só se soma à ficha dele).
-- - Os dados do pedido (Instagram, ramo, de onde veio, resumo) ficam aqui,
--   e não em teste7d_inscricoes, que só ganha nome, e-mail, WhatsApp e UTMs.

BEGIN;

CREATE TABLE IF NOT EXISTS painel_lead_pedido_ady (
  id_externo text PRIMARY KEY CHECK (char_length(id_externo) BETWEEN 1 AND 200),
  lead_id uuid NOT NULL REFERENCES teste7d_inscricoes(id) ON DELETE CASCADE,
  -- true = este pedido criou o lead; false = o lead já existia (mesmo e-mail).
  lead_novo boolean NOT NULL,
  origem_detalhe text CHECK (char_length(origem_detalhe) <= 300),
  instagram text CHECK (char_length(instagram) <= 100),
  ramo text CHECK (char_length(ramo) <= 200),
  observacoes text CHECK (char_length(observacoes) <= 2000),
  pedido_em timestamptz,                       -- quando a pessoa pediu, no app
  recebido_em timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS painel_lead_pedido_ady_lead_idx ON painel_lead_pedido_ady (lead_id, recebido_em DESC);

-- Permissões do painel_app (esta migração é a fonte de verdade delas).
GRANT SELECT, INSERT ON painel_lead_pedido_ady TO painel_app;
GRANT INSERT (utm_medium, utm_campaign) ON teste7d_inscricoes TO painel_app;

COMMIT;
