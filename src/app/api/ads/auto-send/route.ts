import { z } from "zod";
import { adminHandler } from "@/lib/api";
import { AutoSendError, autoSendPatchSchema, getAutoSendSettings, listAutoSendResults, updateAutoSendSettings, type AutoSendDecision } from "@/lib/ads/auto-send";
import { getAdminSession } from "@/lib/auth/admin";
import { errorJson, jsonNoStore } from "@/lib/http";
import { requesterFromSession } from "@/lib/publish/service";
import { getSql } from "@/lib/sql";
import { parseJsonBody } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const query = z.object({
  channel: z.enum(["mercadolivre", "nuvemshop"]).optional(),
  decision: z.enum(["WOULD_SEND", "WOULD_CREATE_CUSTOMER", "BLOCKED", "ERROR", "SENT", "SEND_FAILED", "SEND_UNKNOWN"]).optional(),
});

/** GET /api/ads/auto-send — configuração do envio automático e resultados (?channel, ?decision). */
export const GET = adminHandler(
  async (req) => {
    const q = query.safeParse(Object.fromEntries(req.nextUrl.searchParams));
    const filter = q.success ? q.data : {};
    const sql = getSql();
    const [settings, results] = await Promise.all([getAutoSendSettings(sql), listAutoSendResults(sql, { channel: filter.channel, decision: filter.decision as AutoSendDecision | undefined })]);
    return jsonNoStore({ settings, ...results });
  },
  { rateLimitPerMinute: 30 },
);

/** PATCH /api/ads/auto-send — modo por canal (desligado, simulação, envio real com confirmação) e limites. */
export const PATCH = adminHandler(
  async (req) => {
    const b = await parseJsonBody(req, autoSendPatchSchema);
    if (!b.ok) return b.response;
    try {
      const settings = await updateAutoSendSettings(getSql(), b.data, requesterFromSession(getAdminSession(req)?.sid));
      return jsonNoStore({ settings });
    } catch (err) {
      if (err instanceof AutoSendError) return errorJson(400, err.code, err.message);
      throw err;
    }
  },
  { mutating: true, rateLimitPerMinute: 10 },
);
