import { formatDateTime, formatMoney, listingStatusLabel } from "@/lib/format";
import { EXISTING_SOURCE_LABEL, type ExistingListing } from "@/lib/publish/existing";

/**
 * Aviso de que o produto já tem anúncio no Mercado Livre (criado pelo integrador ou direto no ML).
 * Serve para não duplicar anúncio: mostra cada anúncio com link, situação e o motivo da identificação.
 */
export function ExistingListingsNotice(props: {
  listings: Pick<ExistingListing, "itemId" | "variationId" | "variationLabel" | "title" | "status" | "permalink" | "price" | "source">[];
  inventoryReadAt?: string | Date | null;
  /** Texto de abertura; o padrão explica o risco de duplicar. */
  lead?: React.ReactNode;
  style?: React.CSSProperties;
}) {
  if (!props.listings.length) return null;
  const confirmed = props.listings.some((l) => l.source !== "SUGGESTED");
  return (
    <div className="alert warn" role="status" style={props.style}>
      <strong>
        {confirmed ? "Este produto já está anunciado no Mercado Livre" : "Este produto provavelmente já está anunciado no Mercado Livre"} (
        {props.listings.length} {props.listings.length === 1 ? "anúncio" : "anúncios"}).
      </strong>{" "}
      {props.lead ?? "Confira antes de criar um novo anúncio para não duplicar."}
      <ul style={{ margin: "8px 0 0", paddingLeft: 18 }}>
        {props.listings.map((l) => {
          const st = listingStatusLabel(l.status);
          return (
            <li key={`${l.itemId}:${l.variationId}`}>
              {l.permalink ? (
                <a href={l.permalink} target="_blank" rel="noopener noreferrer">
                  <strong>{l.itemId}</strong>
                </a>
              ) : (
                <strong>{l.itemId}</strong>
              )}
              {l.variationLabel ? ` · ${l.variationLabel}` : ""} <span className={`chip ${st.tone}`}>{st.text}</span>
              {l.price ? ` ${formatMoney(l.price)}` : ""}
              {l.title ? <> · {l.title}</> : null} <small className="muted">({EXISTING_SOURCE_LABEL[l.source]})</small>
            </li>
          );
        })}
      </ul>
      <small className="muted" style={{ display: "block", marginTop: 6 }}>
        Anúncios criados direto no Mercado Livre vêm do inventário da conta
        {props.inventoryReadAt ? `, lido em ${formatDateTime(props.inventoryReadAt)}` : ""}; um anúncio criado há poucos minutos pode ainda não aparecer. Vínculos e
        sugestões: <a href="/anuncios/vinculacao">Vinculação de anúncios</a>.
      </small>
    </div>
  );
}
