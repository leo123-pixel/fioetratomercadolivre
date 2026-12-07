# Retenção do histórico de sincronização

Em 27/11/2026 o banco (Supabase, plano gratuito) passou do limite de 0,5 GB. Quatro tabelas de diagnóstico das
automações somavam ~418 MB, porque cada execução gravava uma linha por variante/anúncio e nada era apagado:

| Tabela | Tamanho | O que guarda |
|---|---|---|
| `stock_sync_proposals` | 181 MB | propostas do estoque automático ADS → ML |
| `nuvemshop_sync_items` | 129 MB | decisão por variante de cada execução Nuvemshop (preço e estoque) |
| `inventory_sync_proposals` | 75 MB | propostas do Inventory Core por pool/canal |
| `price_sync_proposals` | 33 MB | propostas do preço automático ADS → ML |

## O que a retenção apaga

`src/lib/maintenance/retention.ts`, chamada no começo do tick do agendador (no máximo 1×/h, até 20 s, em lotes de
10 mil; a primeira limpeza grande termina ao longo de alguns ticks).

| Tabela | Apaga depois de | Nunca apaga |
|---|---|---|
| `nuvemshop_sync_items` | 3 dias (30 se ligada a uma escrita) | a última de cada variante × tipo |
| `inventory_sync_proposals` | 3 dias | — (o núcleo só lê as da execução atual) |
| `stock_sync_proposals` | 1 dia (7 até 27/11/2026, 3 até 07/12/2026) | abertas (PROPOSED/APPROVED), ligadas a `stock_sync_jobs`, a última de cada estoque e a última com modelo de estoque conhecido |
| `price_sync_proposals` | 7 dias | abertas (PROPOSED/APPLYING), preços aplicados (`applied_at`), a última de cada anúncio |
| `inventory_movements` | 7 dias, só `ADS_STOCK_SNAPSHOT` (leitura de saldo da ADS) | todos os outros tipos: pedidos, reservas, cotas, envios à ADS, divergências |
| `inventory_snapshots` | 7 dias | a última leitura de cada estoque |
| `inventory_outbox_events` | 7 dias, só `SUPPRESSED_SHADOW` | pendentes (`PENDING`) |
| `stock_sync_attempts` | 30 dias | — |

Fora desta rotina, o agendador apaga eventos do ML concluídos/ignorados (`marketplace_webhook_events`) depois de
`MELI_EVENT_RETENTION_DAYS` dias: 14 por padrão desde 07/12/2026 (eram 90).

Reservas, cotas, divergências e auditoria do Inventory Core não são tocados. `inventory_movements` continua somente
inclusão: o gatilho recusa qualquer UPDATE e só aceita DELETE de `ADS_STOCK_SNAPSHOT` com mais de 7 dias (migration
`20261207000000_inventory_snapshot_retention`). O último resultado fica em
`app_settings.history_retention_last`.

## Para o tamanho cair no painel do Supabase (uma vez)

Apagar linhas não encolhe o arquivo: o Postgres só reaproveita o espaço. Depois que a primeira limpeza terminar
(`history_retention_last.complete = true`), rodar no SQL Editor do Supabase, de preferência fora do horário da ADS:

```sql
SELECT value FROM app_settings WHERE key = 'history_retention_last';
```

```sql
VACUUM FULL ANALYZE stock_sync_proposals;
VACUUM FULL ANALYZE nuvemshop_sync_items;
VACUUM FULL ANALYZE inventory_sync_proposals;
VACUUM FULL ANALYZE price_sync_proposals;
```

`VACUUM FULL` reescreve a tabela e a bloqueia enquanto roda (segundos, para estes tamanhos): uma sincronização que
cair nesse momento espera ou falha e é refeita no tick seguinte. Se o editor reclamar de transação, rodar um comando
por vez.

## Ajuste de 27/11/2026: propostas de estoque ML com 3 dias

Depois do `VACUUM FULL`, `stock_sync_proposals` ainda tinha ~100 MB, quase tudo da última semana (a sincronização
de estoque grava uma proposta por estoque a cada ciclo). A retenção caiu de 7 para 3 dias. O excedente sai nas
limpezas horárias seguintes; para o arquivo encolher de novo, rodar uma vez depois que `complete = true`:

```sql
VACUUM FULL ANALYZE stock_sync_proposals;
```

## 07/12/2026: banco de novo em 100% (0,502 / 0,5 GB)

A retenção acima estava rodando (limpeza completa a cada hora), mas outras tabelas cresciam sem limite:

| Tabela | Tamanho | Causa |
|---|---|---|
| `stock_sync_proposals` | 102 MB | ~10 mil propostas/dia de ~3 KB; com 3 dias, estável em ~100 MB |
| `marketplace_webhook_events` | 63 MB | ~2 mil eventos/dia guardados por 90 dias |
| `inventory_movements` | 56 MB | leituras de saldo da ADS gravadas no ledger a cada ciclo, nunca apagadas |
| `inventory_snapshots` | 16 MB | idem, sem leitor |
| `stock_sync_attempts` | 11 MB | request/response de cada atualização de estoque no ML |
| `inventory_outbox_events` | 10 MB | eventos suprimidos no modo sombra |

Depois do deploy, esperar a primeira limpeza completa (pode levar alguns ticks) e rodar uma vez, um comando por vez:

```sql
SELECT value FROM app_settings WHERE key = 'history_retention_last';
```

```sql
VACUUM FULL ANALYZE stock_sync_proposals;
VACUUM FULL ANALYZE marketplace_webhook_events;
VACUUM FULL ANALYZE inventory_movements;
VACUUM FULL ANALYZE inventory_snapshots;
VACUUM FULL ANALYZE stock_sync_attempts;
VACUUM FULL ANALYZE inventory_outbox_events;
```
