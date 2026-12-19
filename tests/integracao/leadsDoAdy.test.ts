import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { POST } from "@/app/api/integracao/ady/leads/route";
import { apagarLead } from "@/lib/apagarLead";
import { corpoLeadDoAdy, DOMINIO_SEM_EMAIL, emailDeMentira, pedidosDoAdy, receberLeadDoAdy, tokenConfere } from "@/lib/leadsDoAdy";
import { cadastrar, limparTudo, sqlDono } from "./apoio";

const TOKEN = "token-de-teste-da-integracao-com-mais-de-32-caracteres";

const PEDIDO = {
  id_externo: "pedido-1",
  nome: "Joana do Quiz",
  whatsapp: "5585998887777",
  email: "joana@exemplo.com.br",
  instagram: "@joanadoces",
  ramo: "Alimentação",
  origem: "ady_especialista",
  origem_detalhe: "quiz / quer ajuda com anúncios",
  utm_source: "ady",
  utm_medium: "app",
  utm_campaign: "especialista_quiz",
  etapa_comercial: "pediu_especialista",
  observacoes: "Quer anunciar no Instagram.\nTem loja física.",
  criado_em: "2026-12-19T13:00:00.000Z",
};

const receber = (extra: Record<string, unknown> = {}) => receberLeadDoAdy(corpoLeadDoAdy.parse({ ...PEDIDO, ...extra }));

function pedirHttp(corpo: unknown, token: string | null = TOKEN) {
  return POST(
    new Request("http://localhost:3000/api/integracao/ady/leads", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: typeof corpo === "string" ? corpo : JSON.stringify(corpo),
    }),
  );
}

const leads = () => sqlDono<{ id: string; nome: string; email: string; whatsapp: string; utm_source: string; utm_medium: string; utm_campaign: string }>(
  "SELECT id, nome, email, whatsapp, utm_source, utm_medium, utm_campaign FROM teste7d_inscricoes ORDER BY created_at",
);

beforeEach(async () => {
  await limparTudo();
  process.env.CRM_LEADS_TOKEN = TOKEN;
});
afterEach(() => {
  delete process.env.CRM_LEADS_TOKEN;
});

describe("leads do app ady", () => {
  it("cria o lead com as UTMs do app e guarda o pedido", async () => {
    const r = await receber();
    expect(r).toMatchObject({ leadNovo: true, repetido: false });
    const [lead] = await leads();
    expect(lead).toMatchObject({ id: r.id, nome: "Joana do Quiz", email: "joana@exemplo.com.br", whatsapp: "5585998887777", utm_source: "ady", utm_medium: "app", utm_campaign: "especialista_quiz" });
    const [pedido] = await pedidosDoAdy([r.id]);
    expect(pedido).toMatchObject({ id_externo: "pedido-1", lead_novo: true, instagram: "joanadoces", ramo: "Alimentação", origem_detalhe: "quiz / quer ajuda com anúncios" });
    expect(pedido.observacoes).toContain("Tem loja física.");
    expect(pedido.pedido_em?.toISOString()).toBe("2026-12-19T13:00:00.000Z");
    const auditoria = await sqlDono<{ acao: string; usuario_id: string | null; detalhe: unknown }>("SELECT acao, usuario_id, detalhe FROM painel_auditoria");
    expect(auditoria).toEqual([{ acao: "receber_lead_ady", usuario_id: null, detalhe: { lead_novo: true } }]);
  });

  it("o mesmo pedido de novo não duplica nada", async () => {
    const primeiro = await receber();
    const segundo = await receber();
    expect(segundo).toEqual({ id: primeiro.id, leadNovo: true, repetido: true });
    expect(await leads()).toHaveLength(1);
    expect(await pedidosDoAdy([primeiro.id])).toHaveLength(1);
  });

  it("e-mail que já existe: soma o pedido ao lead (sem mexer nele)", async () => {
    const [existente] = await sqlDono<{ id: string }>(
      "INSERT INTO teste7d_inscricoes (nome, email, whatsapp, utm_source) VALUES ('Joana LP', 'JOANA@exemplo.com.br', '5585911112222', 'facebook') RETURNING id",
    );
    const r = await receber({ id_externo: "pedido-2" });
    expect(r).toEqual({ id: existente.id, leadNovo: false, repetido: false });
    const todos = await leads();
    expect(todos).toHaveLength(1);
    expect(todos[0]).toMatchObject({ nome: "Joana LP", utm_source: "facebook" });
  });

  it("sem e-mail: marcador .invalid; o segundo pedido do mesmo WhatsApp vai para o mesmo lead", async () => {
    const a = await receber({ id_externo: "sem-email-1", email: null });
    const b = await receber({ id_externo: "sem-email-2", email: "" });
    expect(b).toMatchObject({ id: a.id, leadNovo: false });
    const [lead] = await leads();
    expect(lead.email.endsWith(`@${DOMINIO_SEM_EMAIL}`)).toBe(true);
    expect(emailDeMentira(lead.email)).toBe(true);
    expect(await pedidosDoAdy([a.id])).toHaveLength(2);
  });

  it("lead mesclado: o pedido vai para o principal", async () => {
    const [principal, duplicado] = await sqlDono<{ id: string }>(
      `INSERT INTO teste7d_inscricoes (nome, email, whatsapp) VALUES
         ('Principal', 'principal@exemplo.com.br', '5585911112222'),
         ('Duplicado', 'joana@exemplo.com.br', '5585911113333') RETURNING id`,
    );
    await sqlDono("INSERT INTO painel_lead_mescla (duplicado_id, principal_id) VALUES ($1, $2)", [duplicado.id, principal.id]);
    expect((await receber()).id).toBe(principal.id);
  });

  it("recusa WhatsApp de fora do Brasil, nome curto e e-mail inválido, sem gravar nada", async () => {
    await expect(receber({ whatsapp: "351912345678" })).rejects.toMatchObject({ campo: "whatsapp" });
    await expect(receber({ nome: "J" })).rejects.toMatchObject({ campo: "nome" });
    await expect(receber({ email: "nao-e-email" })).rejects.toMatchObject({ campo: "email" });
    expect(await leads()).toHaveLength(0);
  });

  it("apagar o lead leva os pedidos junto", async () => {
    const r = await receber();
    const superAdmin = await cadastrar("super@exemplo.com.br", "admin");
    await sqlDono("UPDATE painel_usuarios SET papel = 'super_admin' WHERE id = $1", [superAdmin]);
    await apagarLead({ id: superAdmin, papel: "super_admin" }, r.id, "joana@exemplo.com.br");
    expect(await sqlDono("SELECT 1 FROM painel_lead_pedido_ady")).toHaveLength(0);
  });
});

describe("rota POST /api/integracao/ady/leads", () => {
  it("201 ao criar, 200 no repetido, sem dado pessoal na resposta", async () => {
    const r1 = await pedirHttp(PEDIDO);
    expect(r1.status).toBe(201);
    const corpo = await r1.json();
    expect(Object.keys(corpo).sort()).toEqual(["id", "lead_novo", "repetido"]);
    expect((await pedirHttp(PEDIDO)).status).toBe(200);
  });

  it("401 sem token ou com token errado; 503 sem a variável", async () => {
    expect((await pedirHttp(PEDIDO, null)).status).toBe(401);
    expect((await pedirHttp(PEDIDO, "outro-token-qualquer-com-mais-de-32-caracteres")).status).toBe(401);
    delete process.env.CRM_LEADS_TOKEN;
    expect((await pedirHttp(PEDIDO)).status).toBe(503);
    expect(await leads()).toHaveLength(0);
  });

  it("400 corpo quebrado, 422 campo inválido, 413 corpo grande", async () => {
    expect((await pedirHttp("{quebrado")).status).toBe(400);
    expect((await pedirHttp({ nome: "Sem id" })).status).toBe(400);
    const r = await pedirHttp({ ...PEDIDO, whatsapp: "123" });
    expect(r.status).toBe(422);
    expect(await r.json()).toMatchObject({ campo: "whatsapp" });
    expect((await pedirHttp({ ...PEDIDO, observacoes: "x".repeat(40_000) })).status).toBe(413);
  });

  it("tokenConfere só aceita Bearer com o token exato", () => {
    expect(tokenConfere(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(tokenConfere(`bearer  ${TOKEN} `, TOKEN)).toBe(true);
    expect(tokenConfere(TOKEN, TOKEN)).toBe(false);
    expect(tokenConfere("Bearer ", TOKEN)).toBe(false);
    expect(tokenConfere(null, TOKEN)).toBe(false);
  });
});
