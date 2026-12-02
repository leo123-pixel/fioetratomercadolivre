"use client";

import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "@/lib/client-api";

type Channel = "mercadolivre" | "nuvemshop";
type Decision = "WOULD_SEND" | "WOULD_CREATE_CUSTOMER" | "BLOCKED" | "ERROR" | "SENT" | "SEND_FAILED" | "SEND_UNKNOWN";
type Mode = "OFF" | "SIMULATE" | "SEND";

interface Settings {
  mercadolivre: { mode: Mode };
  nuvemshop: { mode: Mode };
  delayMinutes: number;
  maxPerTick: number;
  lookbackDays: number;
  maxSendsPerTick: number;
}

const CONFIRMATION = "ENVIAR AUTOMATICAMENTE";

interface Row {
  channel: Channel;
  externalId: string;
  orderRefs: string[];
  label: string | null;
  decision: Decision;
  issues: { code: string; message: string; blocking: boolean }[];
  total: string | null;
  customerStatus: string | null;
  evaluatedAt: string;
  sentStatus: string | null;
  adsPedidoId: number | null;
  sentBy: string | null;
}

interface Data {
  settings: Settings;
  environment: string | null;
  rows: Row[];
  counts: { channel: Channel; decision: Decision; n: number }[];
}

const CHANNELS: Channel[] = ["mercadolivre", "nuvemshop"];
const CHANNEL: Record<Channel, string> = { mercadolivre: "Mercado Livre", nuvemshop: "Nuvemshop" };
const DECISION: Record<Decision, { text: string; tone: string }> = {
  WOULD_SEND: { text: "enviaria", tone: "ok" },
  WOULD_CREATE_CUSTOMER: { text: "cadastraria o cliente e enviaria", tone: "info" },
  BLOCKED: { text: "bloqueado (envio manual)", tone: "warn" },
  ERROR: { text: "erro", tone: "danger" },
  SENT: { text: "enviado automaticamente", tone: "ok" },
  SEND_FAILED: { text: "ADS recusou (envio manual)", tone: "danger" },
  SEND_UNKNOWN: { text: "resultado incerto: conferir na ADS", tone: "danger" },
};
const SUMMARY: Decision[] = ["SENT", "WOULD_SEND", "WOULD_CREATE_CUSTOMER", "BLOCKED", "SEND_FAILED", "SEND_UNKNOWN", "ERROR"];

const money = (v: string | null) => (v === null ? "—" : new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(Number(v)));
const when = (v: string) => new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Campo_Grande" }).format(new Date(v));
const orderHref = (r: Row) => (r.channel === "mercadolivre" ? `/pedidos/${r.orderRefs[0]}` : `/nuvemshop/pedidos/${r.orderRefs[0]}`);
const sentText = (r: Row) =>
  r.sentStatus
    ? `${r.sentStatus === "SENT" ? "enviado" : r.sentStatus.toLowerCase()}${r.adsPedidoId ? ` · ADS ${r.adsPedidoId}` : ""}${r.sentBy === "system:auto-send" ? " (automático)" : r.sentBy ? " (manual)" : ""}`
    : null;

/** Simulação do envio automático: liga por canal, ajusta espera/lote/janela e mostra o que seria enviado. */
export function AutoSendPanel() {
  const [data, setData] = useState<Data | null>(null);
  const [channel, setChannel] = useState<Channel | "">("");
  const [decision, setDecision] = useState<Decision | "">("");
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const qs = new URLSearchParams();
    if (channel) qs.set("channel", channel);
    if (decision) qs.set("decision", decision);
    const r = await api<Data>(`/api/ads/auto-send?${qs}`);
    if (r.ok) setData(r.data);
    else setMsg(errorText(r));
  }, [channel, decision]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (patch: Partial<Settings> & { confirmation?: string }) => {
    setBusy(true);
    setMsg(null);
    const r = await api<{ settings: Settings }>("/api/ads/auto-send", { method: "PATCH", body: patch });
    setBusy(false);
    if (!r.ok) {
      setMsg(errorText(r));
      return;
    }
    setMsg("Configuração salva.");
    await load();
  };

  /** Ligar o envio real pede a frase de confirmação (grava pedidos e clientes de verdade na ADS). */
  const setMode = (c: Channel, mode: Mode) => {
    if (mode !== "SEND") return void save({ [c]: { mode } });
    const typed = window.prompt(
      `Ligar o ENVIO REAL de pedidos do ${CHANNEL[c]} para a ADS (${data?.environment ?? "?"}): pedidos sem bloqueio serão enviados e clientes novos cadastrados automaticamente. Digite: ${CONFIRMATION}`,
    );
    if (!typed) return;
    void save({ [c]: { mode }, confirmation: typed });
  };

  const numberField = (key: "delayMinutes" | "maxPerTick" | "lookbackDays" | "maxSendsPerTick", label: string, min: number, max: number) => (
    <label>
      {label}{" "}
      <input
        type="number"
        min={min}
        max={max}
        defaultValue={data?.settings[key]}
        disabled={busy}
        style={{ width: 80 }}
        onBlur={(e) => {
          const v = Number(e.target.value);
          if (data && Number.isInteger(v) && v !== data.settings[key]) void save({ [key]: v });
        }}
      />
    </label>
  );

  if (!data) return <p className="muted">{msg ?? "Carregando…"}</p>;
  const s = data.settings;
  const count = (c: Channel, d: Decision) => data.counts.find((x) => x.channel === c && x.decision === d)?.n ?? 0;

  return (
    <>
      <section className="card">
        <h2>Modo por canal</h2>
        <p className="muted">
          A cada ciclo do agendador, dentro do horário da ADS, os pedidos pagos ainda não enviados passam pelo mesmo caminho do envio manual (dados do comprador, cliente na ADS,
          montagem e validação). <strong>Simulação</strong>: só consultas, nada é gravado na ADS. <strong>Envio automático</strong>: os pedidos sem nenhum bloqueio são enviados
          (e o cliente novo é cadastrado) com as mesmas travas do envio manual; bloqueados continuam para o envio manual. Uma recusa da ADS ou resultado incerto suspende os
          envios do canal no ciclo e gera alerta no painel.
        </p>
        <div className="toolbar" style={{ flexWrap: "wrap", gap: 12 }}>
          {CHANNELS.map((c) => (
            <label key={c}>
              {CHANNEL[c]}{" "}
              <select value={s[c].mode} disabled={busy} onChange={(e) => setMode(c, e.target.value as Mode)}>
                <option value="OFF">Desligado</option>
                <option value="SIMULATE">Simulação</option>
                <option value="SEND">Envio automático</option>
              </select>
            </label>
          ))}
          {numberField("delayMinutes", "Esperar depois do pedido (min)", 0, 1440)}
          {numberField("maxPerTick", "Pedidos avaliados por ciclo", 1, 50)}
          {numberField("maxSendsPerTick", "Envios por ciclo", 1, 20)}
          {numberField("lookbackDays", "Pedidos dos últimos (dias)", 1, 30)}
        </div>
        {msg && <p className="muted">{msg}</p>}
        <p className="muted">Ambiente ADS: {data.environment ?? "não configurado"}</p>
      </section>

      <section className="card">
        <h2>Resumo</h2>
        <table className="data">
          <thead>
            <tr>
              <th>Canal</th>
              {SUMMARY.map((d) => (
                <th key={d} className="num">
                  {DECISION[d].text}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {CHANNELS.map((c) => (
              <tr key={c}>
                <td>{CHANNEL[c]}</td>
                {SUMMARY.map((d) => (
                  <td key={d} className="num">
                    {count(c, d)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="card">
        <div className="toolbar" style={{ gap: 12 }}>
          <h2 style={{ margin: 0 }}>Pedidos avaliados</h2>
          <select value={channel} onChange={(e) => setChannel(e.target.value as Channel | "")}>
            <option value="">Todos os canais</option>
            {CHANNELS.map((c) => (
              <option key={c} value={c}>
                {CHANNEL[c]}
              </option>
            ))}
          </select>
          <select value={decision} onChange={(e) => setDecision(e.target.value as Decision | "")}>
            <option value="">Todas as decisões</option>
            {(Object.keys(DECISION) as Decision[]).map((d) => (
              <option key={d} value={d}>
                {DECISION[d].text}
              </option>
            ))}
          </select>
        </div>
        {data.rows.length ? (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Pedido</th>
                  <th>Canal</th>
                  <th>idExterno</th>
                  <th>Decisão</th>
                  <th>Motivos</th>
                  <th className="num">Total ADS</th>
                  <th>Envio real</th>
                  <th>Avaliado em</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r) => (
                  <tr key={`${r.channel}:${r.externalId}`}>
                    <td>
                      <a href={orderHref(r)}>{r.label ?? r.orderRefs[0]}</a>
                    </td>
                    <td>{CHANNEL[r.channel]}</td>
                    <td>{r.externalId}</td>
                    <td>
                      <span className={`chip ${DECISION[r.decision].tone}`}>{DECISION[r.decision].text}</span>
                    </td>
                    <td>
                      {r.issues.length ? (
                        <ul style={{ margin: 0, paddingLeft: 16 }}>
                          {r.issues.map((i) => (
                            <li key={i.code + i.message} className={i.blocking ? undefined : "muted"}>
                              {i.message}
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td className="num">{money(r.total)}</td>
                    <td>{sentText(r) ?? <span className="muted">não enviado</span>}</td>
                    <td>{when(r.evaluatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">Nenhum pedido avaliado ainda. Ligue a simulação de um canal: os pedidos aparecem a partir do próximo ciclo do agendador.</p>
        )}
      </section>
    </>
  );
}
