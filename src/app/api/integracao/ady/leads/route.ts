import { json } from "@/lib/api";
import { corpoLeadDoAdy, ErroLeadDoAdy, receberLeadDoAdy, tokenConfere, tokenDaIntegracao } from "@/lib/leadsDoAdy";

/** Corpo maior que isso é recusado sem ler (o do app tem poucos KB). */
const TAMANHO_MAXIMO = 32 * 1024;

/**
 * POST /api/integracao/ady/leads — leads do "Falar com especialista" do app
 * ady (regra em src/lib/leadsDoAdy.ts). Sem sessão: entra quem tem o token
 * (Authorization: Bearer CRM_LEADS_TOKEN). Fora do porteiro (src/proxy.ts).
 *
 * Respostas: 201 lead criado ou pedido somado a um lead que já existia;
 * 200 pedido repetido (mesmo id_externo; nada gravado); 400 corpo inválido;
 * 401 token errado; 413 corpo grande demais; 422 campo inválido (nome,
 * e-mail ou WhatsApp); 503 integração desligada (sem CRM_LEADS_TOKEN).
 * Nenhuma resposta devolve dado pessoal.
 */
export async function POST(request: Request) {
  const esperado = tokenDaIntegracao();
  if (!esperado) return json({ erro: "integracao_desligada" }, 503);
  if (!tokenConfere(request.headers.get("authorization"), esperado)) return json({ erro: "nao_autorizado" }, 401);

  const texto = await request.text().catch(() => "");
  if (texto.length > TAMANHO_MAXIMO) return json({ erro: "corpo_grande_demais" }, 413);
  let bruto: unknown = null;
  try {
    bruto = JSON.parse(texto);
  } catch {
    /* fica null */
  }
  const corpo = corpoLeadDoAdy.safeParse(bruto);
  if (!corpo.success) return json({ erro: "pedido_invalido" }, 400);

  try {
    const r = await receberLeadDoAdy(corpo.data);
    return json({ id: r.id, lead_novo: r.leadNovo, repetido: r.repetido }, r.repetido ? 200 : 201);
  } catch (e) {
    if (!(e instanceof ErroLeadDoAdy)) throw e;
    return json({ erro: "invalido", campo: e.campo, mensagem: e.message }, 422);
  }
}
