import { requireAdminPage } from "@/lib/auth/page-guard";
import { PageProblem } from "../../PageProblem";
import { AutoSendPanel } from "./AutoSendPanel";

export const dynamic = "force-dynamic";

export default async function EnvioAutomaticoPage() {
  if ((await requireAdminPage("/pedidos/envio-automatico")) === "config") return <PageProblem kind="config" />;
  return (
    <>
      <p className="breadcrumb">Pedidos › Envio automático à ADS</p>
      <div className="page-head">
        <h1>Envio automático de pedidos à ADS</h1>
        <span className="muted">Simulação ou envio real, por canal; pedidos com bloqueio continuam no envio manual</span>
      </div>
      <AutoSendPanel />
    </>
  );
}
