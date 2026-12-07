-- Retenção das leituras de saldo da ADS no ledger do Inventory Core.
-- inventory_movements continua somente inclusão: UPDATE é sempre recusado e DELETE só é aceito para leituras de
-- saldo (ADS_STOCK_SNAPSHOT, observação da ADS) com mais de 7 dias, apagadas pela retenção horária
-- (src/lib/maintenance/retention.ts). Pedidos, reservas, cotas, envios à ADS e divergências nunca podem ser apagados.
CREATE OR REPLACE FUNCTION "inventory_movements_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD."event_type" = 'ADS_STOCK_SNAPSHOT' AND OLD."recorded_at" < now() - interval '7 days' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'inventory_movements é somente inclusão (auditoria)';
END;
$$;
