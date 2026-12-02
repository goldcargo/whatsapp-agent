import { describe, expect, it, vi } from "vitest";
import { parseHandoff } from "../src/handoff.js";
import {
  advisorMessage,
  combineNotifiers,
  createWhatsAppNotifier,
  noticeTitle,
  parseAdvisorNumbers,
  type HandoffNotice,
} from "../src/notify.js";
import { MemoryStore } from "../src/store.js";
import type { ZernioClient } from "../src/zernio.js";

const BLOCK = `#TRASPASO_ASESOR
PRIORIDAD: URGENTE
TIPO: RECLAMO
ALERTAS: Ninguna
IDIOMA DEL CLIENTE: Español
--- CONTACTO ---
Nombre: Ana Ruiz`;

const notice: HandoffNotice = {
  conversationId: "conv_cliente",
  accountId: "acc_1",
  phone: "+573001112233",
  customerName: "Ana",
  info: parseHandoff(BLOCK),
  block: BLOCK,
  at: "2026-12-02T15:00:00.000Z",
};

function zernioMock(opts: { existing?: Record<string, string>; failSend?: boolean } = {}) {
  const sent: Array<{ conversationId: string; text: string }> = [];
  const templates: unknown[] = [];
  const zernio: ZernioClient = {
    sendText: vi.fn(async (conversationId, _a, text) => {
      if (opts.failSend) throw new Error("Zernio 403: fuera de la ventana de 24 horas");
      sent.push({ conversationId, text });
    }),
    getHistory: vi.fn(async () => []),
    findConversationId: vi.fn(async (_a, digits) => opts.existing?.[digits] ?? null),
    startTemplateConversation: vi.fn(async (input) => {
      templates.push(input);
      return `conv_tpl_${input.participantId}`;
    }),
  };
  return { zernio, sent, templates };
}

describe("parseAdvisorNumbers", () => {
  it("acepta comas, espacios y signos, sin duplicados", () => {
    expect(parseAdvisorNumbers("+57 300 123 4567, 573109876543;+57 (300) 123-4567")).toEqual([
      "573001234567",
      "573109876543",
    ]);
    expect(parseAdvisorNumbers("")).toEqual([]);
  });

  it("completa con +57 los celulares colombianos de 10 dígitos", () => {
    expect(parseAdvisorNumbers("3000000001 - Ana, 300 000 0002, +1 305 555 0100")).toEqual([
      "573000000001",
      "573000000002",
      "13055550100",
    ]);
  });
});

describe("mensaje para el asesor", () => {
  it("usa el nombre del bloque y marca urgencia", () => {
    expect(noticeTitle(notice)).toBe("🚨 URGENTE · RECLAMO · Ana Ruiz · +573001112233");
    expect(advisorMessage(notice)).toContain("#TRASPASO_ASESOR");
  });
});

describe("createWhatsAppNotifier", () => {
  it("envía el resumen completo a cada asesor con conversación abierta", async () => {
    const store = new MemoryStore();
    const m = zernioMock({ existing: { "573001234567": "conv_a1", "573109876543": "conv_a2" } });
    const notify = createWhatsAppNotifier({ zernio: m.zernio, store, numbers: ["573001234567", "573109876543"], log: () => {} });
    await notify(notice);
    expect(m.sent.map((s) => s.conversationId)).toEqual(["conv_a1", "conv_a2"]);
    expect(m.sent[0]!.text).toContain("Nombre: Ana Ruiz");
    expect(m.templates).toHaveLength(0);
    expect(await store.getAdvisorConversation("573001234567")).toBe("conv_a1");
  });

  it("fuera de la ventana usa la plantilla y deja el resumen en espera", async () => {
    const store = new MemoryStore();
    const m = zernioMock({ existing: { "573001234567": "conv_a1" }, failSend: true });
    const notify = createWhatsAppNotifier({
      zernio: m.zernio,
      store,
      numbers: ["573001234567"],
      templateName: "goldcargo_aviso_asesor",
      log: () => {},
    });
    await notify(notice);
    expect(m.templates).toEqual([
      {
        accountId: "acc_1",
        participantId: "573001234567",
        templateName: "goldcargo_aviso_asesor",
        templateLanguage: "es",
        templateParams: ["🚨 URGENTE · RECLAMO · Ana Ruiz · +573001112233"],
      },
    ]);
    const pending = await store.takeAdvisorSummaries("573001234567");
    expect(pending).toHaveLength(1);
    expect(pending[0]).toContain("#TRASPASO_ASESOR");
  });

  it("sin plantilla deja el resumen en espera y reporta el error", async () => {
    const store = new MemoryStore();
    const m = zernioMock();
    const notify = createWhatsAppNotifier({ zernio: m.zernio, store, numbers: ["573001234567"], log: () => {} });
    await expect(notify(notice)).rejects.toThrow(/ADVISOR_TEMPLATE_NAME/);
    expect(await store.takeAdvisorSummaries("573001234567")).toHaveLength(1);
  });
});

describe("combineNotifiers", () => {
  it("no falla si al menos un canal funciona", async () => {
    const ok = vi.fn(async () => {});
    const bad = vi.fn(async () => {
      throw new Error("caído");
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(combineNotifiers(ok, bad)(notice)).resolves.toBeUndefined();
    await expect(combineNotifiers(bad)(notice)).rejects.toThrow("caído");
    errorSpy.mockRestore();
  });
});
