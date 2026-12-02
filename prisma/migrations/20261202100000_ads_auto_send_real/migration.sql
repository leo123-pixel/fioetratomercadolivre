-- Envio automático de pedidos à ADS — modo de ENVIO REAL (além da simulação).
-- O resultado registra o envio feito pelo agendador: enviado (com o número do pedido ADS), falha (a ADS recusou)
-- ou resultado incerto (nunca é reenviado sozinho: concilia pelo idExterno, como no envio manual).
ALTER TABLE "ads_auto_send_results" DROP CONSTRAINT "ads_auto_send_mode_check";
ALTER TABLE "ads_auto_send_results" ADD CONSTRAINT "ads_auto_send_mode_check" CHECK ("mode" IN ('SIMULATE', 'SEND'));
ALTER TABLE "ads_auto_send_results" DROP CONSTRAINT "ads_auto_send_decision_check";
ALTER TABLE "ads_auto_send_results" ADD CONSTRAINT "ads_auto_send_decision_check"
  CHECK ("decision" IN ('WOULD_SEND', 'WOULD_CREATE_CUSTOMER', 'BLOCKED', 'ERROR', 'SENT', 'SEND_FAILED', 'SEND_UNKNOWN'));
ALTER TABLE "ads_auto_send_results" ADD COLUMN "ads_pedido_id" INTEGER;
