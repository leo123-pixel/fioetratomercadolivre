-- Envio automático de pedidos à ADS (Mercado Livre e Nuvemshop) — fase de SIMULAÇÃO.
-- O agendador percorre os pedidos pagos ainda não enviados e registra aqui o que o envio automático faria
-- (enviar, cadastrar o cliente e enviar, ou bloqueado com o motivo), usando só leituras: nada é gravado na ADS.
-- Uma linha por pedido ADS (idExterno: "M"/"P" do ML, "N" da Nuvemshop) e ambiente; reavaliada quando o pedido muda.
CREATE TABLE "ads_auto_send_results" (
  "id" BIGSERIAL PRIMARY KEY,
  "channel" TEXT NOT NULL,
  "environment" TEXT NOT NULL,
  "external_id" TEXT NOT NULL,
  -- ML: ids de marketplace_order_inbox do pedido (todos os do pack); Nuvemshop: id do pedido na loja.
  "order_refs" TEXT[] NOT NULL,
  -- Número mostrado na tela (pedido/pack do ML, número do pedido da loja).
  "order_label" TEXT,
  "mode" TEXT NOT NULL,
  "decision" TEXT NOT NULL,
  "issues" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "total" NUMERIC(14,2),
  "customer_status" TEXT,
  "evaluated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  CONSTRAINT "ads_auto_send_channel_check" CHECK ("channel" IN ('mercadolivre', 'nuvemshop')),
  CONSTRAINT "ads_auto_send_mode_check" CHECK ("mode" IN ('SIMULATE')),
  CONSTRAINT "ads_auto_send_decision_check" CHECK ("decision" IN ('WOULD_SEND', 'WOULD_CREATE_CUSTOMER', 'BLOCKED', 'ERROR'))
);
CREATE UNIQUE INDEX "ads_auto_send_order_key" ON "ads_auto_send_results" ("channel", "environment", "external_id");
CREATE INDEX "ads_auto_send_evaluated_idx" ON "ads_auto_send_results" ("evaluated_at" DESC);
CREATE INDEX "ads_auto_send_refs_idx" ON "ads_auto_send_results" USING GIN ("order_refs");
