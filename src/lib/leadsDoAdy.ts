import { createHash, timingSafeEqual } from "node:crypto";
import * as z from "zod";
import { registrarAuditoria } from "./auditoria";
import { pool, transacao } from "./db";
import { UUID } from "./leads";
import { Parametros } from "./sql";
import { EMAIL_MAX, NOME_MAX, NOME_MIN, normalizarWhatsappBR } from "./validacaoLead";

/**
 * Leads que o app ady manda para o painel ("Falar com especialista"), pela
 * rota POST /api/integracao/ady/leads. Contrato do lado do app:
 * clickhero-dev/fury-app-v2, apps/api/src/lib/crm-leads-client.ts.
 *
 * - Quem chama prova quem é pelo token (`Authorization: Bearer`), igual ao
 *   CRM_LEADS_TOKEN do painel. Sem a variável, a integração fica desligada.
 * - Cada pedido tem um `id_externo`. O mesmo pedido enviado de novo não
 *   duplica nada: devolve o lead que ele já criou ou achou.
 * - Lead já existe (mesmo e-mail; sem e-mail, mesmo WhatsApp)? O pedido se
 *   soma à ficha dele. Senão, cria o lead em teste7d_inscricoes com
 *   utm_source "ady", utm_medium "app" e a campanha que veio do app.
 * - Sem e-mail (pedido feito no quiz, antes de criar conta): o lead ganha um
 *   endereço que nunca recebe nada (domínio .invalid, reservado), porque a
 *   tabela exige e-mail.
 * - WhatsApp: só número brasileiro (o banco aceita só ^55 + DDD + número).
 * - Os dados do pedido (Instagram, ramo, origem, resumo) ficam em
 *   painel_lead_pedido_ady e aparecem na ficha do lead.
 * - Auditoria `receber_lead_ady` sem dado pessoal.
 */

/** Endereço de quem pediu sem e-mail. `.invalid` é reservado: nunca entrega. */
export const DOMINIO_SEM_EMAIL = "sem-email.invalid";

export const UTM_SOURCE_ADY = "ady";

const CAMPANHA_MAX = 120;

const textoOpcional = (max: number) =>
  z
    .string()
    .max(max * 4)
    .nullish()
    .transform((v) => {
      const limpo = v?.replace(/\r\n?/g, "\n").trim();
      return limpo ? limpo.slice(0, max) : null;
    });

/** Forma do corpo que o app manda. Campos a mais são ignorados. */
export const corpoLeadDoAdy = z.object({
  id_externo: z.string().trim().min(1).max(200),
  nome: z.string().max(1_000),
  whatsapp: z.string().max(100),
  email: z.string().max(1_000).nullish(),
  instagram: textoOpcional(100),
  ramo: textoOpcional(200),
  origem_detalhe: textoOpcional(300),
  utm_campaign: textoOpcional(CAMPANHA_MAX),
  observacoes: textoOpcional(2_000),
  criado_em: z.string().max(100).nullish(),
});

export type CorpoLeadDoAdy = z.input<typeof corpoLeadDoAdy>;

export class ErroLeadDoAdy extends Error {
  constructor(
    mensagem: string,
    readonly campo: "nome" | "email" | "whatsapp" | "pedido",
  ) {
    super(mensagem);
  }
}

export interface LeadRecebido {
  /** Id do lead no painel. */
  id: string;
  /** true = criou o lead agora; false = somou o pedido a um lead que já existia. */
  leadNovo: boolean;
  /** true = este id_externo já tinha chegado antes (nada foi gravado agora). */
  repetido: boolean;
}

/** Trava das gravações da integração: uma por vez (evita lead duplicado em pedidos simultâneos). */
const TRAVA_LEADS_DO_ADY = 7_301_219;

const formatoDeEmail = z.email();

/** Token configurado no painel (CRM_LEADS_TOKEN), ou null se a integração está desligada. */
export function tokenDaIntegracao(): string | null {
  const token = process.env.CRM_LEADS_TOKEN?.trim();
  return token && token.length >= 32 ? token : null;
}

/** O cabeçalho Authorization traz o token certo? Comparação em tempo constante. */
export function tokenConfere(cabecalho: string | null, esperado: string): boolean {
  const recebido = cabecalho?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? "";
  const a = createHash("sha256").update(recebido).digest();
  const b = createHash("sha256").update(esperado).digest();
  return recebido.length > 0 && timingSafeEqual(a, b);
}

function emailSemEndereco(idExterno: string): string {
  return `ady-${createHash("sha256").update(idExterno).digest("hex").slice(0, 16)}@${DOMINIO_SEM_EMAIL}`;
}

function dataOuNull(valor: string | null | undefined): Date | null {
  if (!valor) return null;
  const data = new Date(valor);
  return Number.isNaN(data.getTime()) ? null : data;
}

/** Confere o pedido e grava. Lança ErroLeadDoAdy se um campo não serve. */
export async function receberLeadDoAdy(corpo: z.output<typeof corpoLeadDoAdy>): Promise<LeadRecebido> {
  const nome = corpo.nome.trim();
  if (nome.length < NOME_MIN || nome.length > NOME_MAX) throw new ErroLeadDoAdy(`Nome precisa ter de ${NOME_MIN} a ${NOME_MAX} caracteres.`, "nome");

  const whatsapp = normalizarWhatsappBR(corpo.whatsapp);
  if (!whatsapp) throw new ErroLeadDoAdy("WhatsApp inválido: só número do Brasil, com DDD.", "whatsapp");

  const emailInformado = corpo.email?.trim().toLowerCase() || null;
  if (emailInformado && (emailInformado.length > EMAIL_MAX || !formatoDeEmail.safeParse(emailInformado).success)) {
    throw new ErroLeadDoAdy("E-mail inválido.", "email");
  }
  const idExterno = corpo.id_externo;

  return transacao(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock($1)", [TRAVA_LEADS_DO_ADY]);

    const ja = await db.query<{ lead_id: string; lead_novo: boolean }>(
      "SELECT lead_id, lead_novo FROM painel_lead_pedido_ady WHERE id_externo = $1",
      [idExterno],
    );
    if (ja.rows[0]) return { id: ja.rows[0].lead_id, leadNovo: ja.rows[0].lead_novo, repetido: true };

    // Lead que já existe: pelo e-mail; sem e-mail, pelo WhatsApp (o mais recente).
    // Se ele foi mesclado em outro, o pedido vai para o principal.
    const existente = await db.query<{ id: string }>(
      `SELECT coalesce(m.principal_id, i.id) AS id
         FROM teste7d_inscricoes i
         LEFT JOIN painel_lead_mescla m ON m.duplicado_id = i.id
        WHERE ${emailInformado ? "lower(i.email) = $1" : "i.whatsapp = $1"}
        ORDER BY i.created_at DESC
        LIMIT 1`,
      [emailInformado ?? whatsapp],
    );

    let leadId = existente.rows[0]?.id ?? null;
    const leadNovo = !leadId;
    if (!leadId) {
      const campanha = corpo.utm_campaign;
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO teste7d_inscricoes (nome, email, whatsapp, utm_source, utm_medium, utm_campaign)
         VALUES ($1, $2, $3, $4, 'app', $5) RETURNING id`,
        [nome, emailInformado ?? emailSemEndereco(idExterno), whatsapp, UTM_SOURCE_ADY, campanha],
      );
      leadId = rows[0].id;
    }

    await db.query(
      `INSERT INTO painel_lead_pedido_ady (id_externo, lead_id, lead_novo, origem_detalhe, instagram, ramo, observacoes, pedido_em)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        idExterno,
        leadId,
        leadNovo,
        corpo.origem_detalhe,
        corpo.instagram?.replace(/^@+/, "") || null,
        corpo.ramo,
        corpo.observacoes,
        dataOuNull(corpo.criado_em),
      ],
    );
    await registrarAuditoria({ usuarioId: null, acao: "receber_lead_ady", leadId, detalhe: { lead_novo: leadNovo } }, db);
    return { id: leadId, leadNovo, repetido: false };
  });
}

export interface PedidoDoAdy {
  id_externo: string;
  lead_id: string;
  lead_novo: boolean;
  origem_detalhe: string | null;
  instagram: string | null;
  ramo: string | null;
  observacoes: string | null;
  pedido_em: Date | null;
  recebido_em: Date;
}

/** Pedidos do app ady destes leads (quem chama já conferiu que pode ver os leads), do mais recente ao mais antigo. */
export async function pedidosDoAdy(leadIds: string[]): Promise<PedidoDoAdy[]> {
  const ids = leadIds.filter((id) => UUID.test(id));
  if (ids.length === 0) return [];
  const p = new Parametros();
  const { rows } = await pool().query<PedidoDoAdy>(
    `SELECT id_externo, lead_id, lead_novo, origem_detalhe, instagram, ramo, observacoes, pedido_em, recebido_em
       FROM painel_lead_pedido_ady
      WHERE lead_id = ANY(${p.add(ids)}::uuid[])
      ORDER BY recebido_em DESC
      LIMIT 50`,
    p.valores,
  );
  return rows;
}

/** O lead ganhou um e-mail de mentira porque pediu sem e-mail? */
export function emailDeMentira(email: string): boolean {
  return email.toLowerCase().endsWith(`@${DOMINIO_SEM_EMAIL}`);
}
