/**
 * Entrega del bloque #TRASPASO_ASESOR al equipo comercial, por dos canales opcionales:
 *
 * 1. Webhook (ADVISOR_WEBHOOK_URL): POST JSON a Slack, Google Chat, Make, Zapier, n8n...
 * 2. WhatsApp (ADVISOR_WHATSAPP_NUMBERS): el resumen llega al chat de cada asesor.
 *
 * WhatsApp solo permite mensajes libres dentro de las 24 horas siguientes al último
 * mensaje del asesor. Fuera de esa ventana se envía la plantilla aprobada
 * ADVISOR_TEMPLATE_NAME con un aviso de una línea, y el resumen queda en espera
 * hasta que el asesor responda (ver deliverPendingSummaries).
 */

import { splitForWhatsApp } from "./filters.js";
import type { HandoffInfo } from "./handoff.js";
import type { Store } from "./store.js";
import type { ZernioClient } from "./zernio.js";

export interface HandoffNotice {
  conversationId: string;
  accountId: string;
  phone: string;
  customerName?: string;
  info: HandoffInfo;
  block: string;
  at: string;
}

export type NotifyFn = (notice: HandoffNotice) => Promise<void>;

/** "+57 300 123 4567, 573101234567" → ["573001234567", "573101234567"] */
export function parseAdvisorNumbers(raw = process.env.ADVISOR_WHATSAPP_NUMBERS ?? ""): string[] {
  const numbers = raw
    .split(/[,;\n]/)
    .map((n) => n.replace(/\D/g, ""))
    .filter((n) => n.length >= 7);
  return [...new Set(numbers)];
}

function customerLabel(notice: HandoffNotice): string {
  const fromBlock = notice.block.match(/^\s*Nombre\s*:\s*(.+)$/im)?.[1]?.trim();
  const name = fromBlock && !/^no informado/i.test(fromBlock) ? fromBlock : notice.customerName;
  return [name, notice.phone].filter(Boolean).join(" · ") || notice.conversationId;
}

/** Título de una línea: "🚨 URGENTE · RECLAMO · Ana Ruiz · +573001234567" */
export function noticeTitle(notice: HandoffNotice): string {
  const head = notice.info.isUrgent ? "🚨 URGENTE" : "Nuevo caso";
  return `${head} · ${notice.info.type} · ${customerLabel(notice)}`;
}

/** Texto completo para el WhatsApp del asesor. */
export function advisorMessage(notice: HandoffNotice): string {
  return `*${noticeTitle(notice)}*\nChat del cliente: ${notice.phone || notice.conversationId}\n\n${notice.block}`;
}

export function createWebhookNotifier(
  url = process.env.ADVISOR_WEBHOOK_URL ?? "",
  urgentUrl = process.env.URGENT_WEBHOOK_URL ?? "",
): NotifyFn {
  return async (notice) => {
    const target = notice.info.isUrgent && urgentUrl ? urgentUrl : url;
    if (!target) return;
    const res = await fetch(target, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        // "text" lo entienden directamente los webhooks entrantes de Slack y Google Chat.
        text: `*${noticeTitle(notice)}*\nConversación Zernio: ${notice.conversationId}\n\n${notice.block}`,
        conversationId: notice.conversationId,
        accountId: notice.accountId,
        phone: notice.phone,
        priority: notice.info.priority,
        type: notice.info.type,
        alerts: notice.info.alerts,
        block: notice.block,
        at: notice.at,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Notificación al asesor falló: ${res.status} ${await res.text()}`);
  };
}

export interface WhatsAppNotifierOptions {
  zernio: ZernioClient;
  store: Store;
  numbers: string[];
  templateName?: string;
  templateLanguage?: string;
  log?: (msg: string, extra?: unknown) => void;
}

export function createWhatsAppNotifier(opts: WhatsAppNotifierOptions): NotifyFn {
  const log = opts.log ?? ((m, e) => console.log(m, e ?? ""));
  return async (notice) => {
    const text = advisorMessage(notice);
    const failures: string[] = [];
    for (const digits of opts.numbers) {
      try {
        await sendToAdvisor(digits, text, notice, opts, log);
      } catch (err) {
        failures.push(`${digits}: ${String(err)}`);
      }
    }
    if (failures.length) throw new Error(`WhatsApp a asesores falló → ${failures.join(" | ")}`);
  };
}

async function sendToAdvisor(
  digits: string,
  text: string,
  notice: HandoffNotice,
  opts: WhatsAppNotifierOptions,
  log: (msg: string, extra?: unknown) => void,
) {
  const accountId = notice.accountId;
  let conversationId = await opts.store.getAdvisorConversation(digits);
  if (!conversationId) {
    conversationId = await opts.zernio.findConversationId(accountId, digits);
    if (conversationId) await opts.store.setAdvisorConversation(digits, conversationId);
  }

  if (conversationId) {
    try {
      for (const part of splitForWhatsApp(text)) {
        await opts.zernio.sendText(conversationId, accountId, part);
      }
      return;
    } catch (err) {
      // Lo más común: la ventana de 24 horas está cerrada. Se intenta con plantilla.
      log("[notify] Mensaje libre al asesor no enviado; se usará la plantilla", { digits, error: String(err) });
    }
  }

  // El resumen queda en espera y se entrega cuando el asesor escriba al número de la empresa.
  await opts.store.queueAdvisorSummary(digits, text);
  if (!opts.templateName) {
    throw new Error(
      "ventana de 24 horas cerrada y sin ADVISOR_TEMPLATE_NAME: el resumen quedó en espera hasta que el asesor escriba al número de la empresa.",
    );
  }
  // Los parámetros de plantilla no admiten saltos de línea ni más de 1024 caracteres.
  const line = noticeTitle(notice).replace(/\s+/g, " ").slice(0, 1000);
  const newId = await opts.zernio.startTemplateConversation({
    accountId,
    participantId: digits,
    templateName: opts.templateName,
    templateLanguage: opts.templateLanguage || "es",
    templateParams: [line],
  });
  await opts.store.setAdvisorConversation(digits, newId);
}

/**
 * Cuando un asesor escribe al número de la empresa, se abre la ventana de 24 horas:
 * se le envían los resúmenes que estaban en espera. Devuelve cuántos se enviaron.
 */
export async function deliverPendingSummaries(
  digits: string,
  conversationId: string,
  accountId: string,
  deps: { zernio: ZernioClient; store: Store },
): Promise<number> {
  await deps.store.setAdvisorConversation(digits, conversationId);
  const pending = await deps.store.takeAdvisorSummaries(digits);
  for (const [i, text] of pending.entries()) {
    try {
      for (const part of splitForWhatsApp(text)) {
        await deps.zernio.sendText(conversationId, accountId, part);
      }
    } catch (err) {
      // Lo que no se pudo enviar vuelve a la cola para el próximo mensaje del asesor.
      for (const rest of pending.slice(i)) await deps.store.queueAdvisorSummary(digits, rest);
      throw err;
    }
  }
  return pending.length;
}

/** Ejecuta varios notificadores; falla solo si todos fallan. */
export function combineNotifiers(...notifiers: NotifyFn[]): NotifyFn {
  return async (notice) => {
    if (notifiers.length === 0) {
      console.warn("[notify] Sin ADVISOR_WEBHOOK_URL ni ADVISOR_WHATSAPP_NUMBERS: el traspaso solo quedó en el registro.");
      return;
    }
    const results = await Promise.allSettled(notifiers.map((n) => n(notice)));
    const errors = results.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => String(r.reason));
    if (errors.length) console.error("[notify] Algún canal falló", errors);
    if (errors.length === notifiers.length) throw new Error(errors.join(" | "));
  };
}

/** Notificador según las variables de entorno. */
export function createNotifierFromEnv(deps: { zernio: ZernioClient; store: Store }): NotifyFn {
  const list: NotifyFn[] = [];
  if (process.env.ADVISOR_WEBHOOK_URL || process.env.URGENT_WEBHOOK_URL) list.push(createWebhookNotifier());
  const numbers = parseAdvisorNumbers();
  if (numbers.length) {
    list.push(
      createWhatsAppNotifier({
        ...deps,
        numbers,
        templateName: process.env.ADVISOR_TEMPLATE_NAME || undefined,
        templateLanguage: process.env.ADVISOR_TEMPLATE_LANGUAGE || "es",
      }),
    );
  }
  return combineNotifiers(...list);
}
