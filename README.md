# painel ady

Painel interno do ady (painel.useady.com.br). App separado do site público
(clickhero2026/site-ady): lê os cadastros do teste grátis de 7 dias
(`teste7d_inscricoes`, no Postgres próprio; o Neon fica como rollback) e tem login, papéis, gestão de usuários e
auditoria.

**Stack:** Next.js 16 (App Router, `src/proxy.ts`), TypeScript, Tailwind 4,
Better Auth (Google + link mágico), `pg` (ou `@neondatabase/serverless`,
conforme `DATABASE_DRIVER`), SendGrid
(API v3 via fetch), Recharts (gráficos do funil), Vitest e Playwright.

## Quem entra

Só quem está em `painel_usuarios` com `ativo = true` — pelo Google ou pelo
link mágico por e-mail. Não há regra por domínio. O primeiro admin vem de
`PAINEL_ADMIN_INICIAL` (só com a tabela vazia); os demais, da tela
**Usuários**.

| Papel   | Início | Leads (lista, ficha, link de ativação) | Novo lead (cadastro manual) | Atribuir responsável | Marcar reunião / Reuniões para fechar | Funil (agregado) | CSV do funil | Perfil (agregado)          | Usuários |
| ------- | :----: | :------------------------------------: | :-------------------------: | :------------------: | :-----------------------------------: | :--------------: | :----------: | :------------------------: | :------: |
| admin   |   ✓    |                 todos                  |  ✓ (escolhe o responsável)  |          ✓           |                   ✓                   |        ✓         |      ✓       |             ✓              |    ✓     |
| suporte |   ✓    |                 todos                  |              —              |          —           |                   ✓                   |        ✓         |      —       |             ✓              |    —     |
| vendas  |   ✓    |      só os seus (os outros dão 404)    |    ✓ (fica responsável)     |          —           |                   —                   |        ✓         |      —       |             ✓              |    —     |
| leitura |   ✓    |                   —                    |              —              |          —           |                   —                   |        ✓         |      —       | ✓, células de 1 a 4 ocultas |    —     |

Toda consulta de lead passa por `leadsVisiveis` (`src/lib/leads.ts`).
Atribuição em `src/lib/atribuicao.ts` (só vendas ou admin ativos podem ser
responsáveis; idempotente; auditoria `atribuir_lead`); desfecho da reunião
em `src/lib/reuniao.ts` (UPDATE condicional a partir de `agendado`,
desfazer em até 24 h). Cadastro manual de lead ("Novo lead", `/leads/novo` e
`POST /api/leads`) em `src/lib/leadManual.ts`: grava com `utm_source =
'manual'`, a pessoa preenche a ativação pelo link de ativação e o lead fica
fora dos indicadores de marketing (funil, origem, perfil), mas entra na lista,
no pipeline e no funil comercial. Os
indicadores do funil (só agregados, sem dado pessoal) saem todos de
`src/lib/funil.ts`, onde estão as definições de cada etapa; o perfil
(`src/lib/perfil.ts`) usa as mesmas definições e cortes, e oculta no
servidor as células pequenas para o papel leitura. Regras
editáveis: checklist de prontidão em `src/config/prontidao.ts`; mensagem do
WhatsApp (a do lead manual e a mensagem com o link de ativação) e endereço
do link de ativação em `src/config/contato.ts`. O mapa de
respostas (`src/lib/teste7dOptions.ts`) é cópia do site.

O papel é relido de `painel_usuarios` a cada requisição (o da sessão é só
informativo). Sessão: vence com 8 h sem uso e pede login de novo 7 dias
depois da autenticação. Link mágico: 10 minutos, uso único, até 5 pedidos
por e-mail e 20 por IP a cada 15 minutos.

## Rodar local

```bash
npm install
npm run db:up                         # Postgres local (docker-compose.yml)
psql postgres://postgres:postgres@localhost:54329/painel \
  -f ../site/db/migrations/20261027_teste7d_inscricoes.sql \
  -f db/migrations/20261028_painel_base.sql
# opcional: rodar como painel_app (crie o usuário e aplique db/grants/painel_app.sql)
cp .env.example .env.local            # e preencher (ver comentários)
npm run dev
```

Sem SendGrid, o link mágico aparece no console (ou em `PAINEL_DEV_EMAIL_DIR`).

## Banco

`DATABASE_DRIVER` escolhe o driver (`src/lib/db.ts`):

- `pg`: Postgres por TCP. É o de produção (Postgres 18 no Easypanel) e o
  de dev/testes. Pool pequeno para serverless (máx. 3 conexões, ociosa
  fecha em 5 s, 5 s para conectar, 15 s por instrução) e
  `attachDatabasePool` na Vercel.
- `neon` (padrão, se vazia): driver do Neon. Só para rollback: trocar a
  variável e a `DATABASE_URL` de volta e fazer novo deploy.

SSL no `pg`: só pelo `DATABASE_CA_CERT` (PEM do certificado do servidor),
sempre verificado. `sslmode` e afins na URL são ignorados de propósito
(no `pg`, eles anulariam o CA). Na Vercel, `pg` sem `DATABASE_CA_CERT` não
sobe. O certificado do servidor é emitido para o IP, então a `DATABASE_URL`
precisa usar o IP como host (um nome não bateria com o certificado).

## Testes

Sempre contra o Postgres local (os testes recusam qualquer host que não
seja localhost). O app roda como `painel_app`, com exatamente as permissões
de `db/grants/painel_app.sql`: coluna não liberada quebra o teste.

```bash
npm run lint
npm run typecheck
npm test            # Vitest: regras + fluxos de login e usuários no banco
npm run test:e2e    # Playwright: build de produção, rotas por papel, sessão, capturas
```

O e2e usa o Google Chrome instalado, roda axe e Lighthouse (acessibilidade)
e grava as capturas em `docs/capturas/`.
O login com Google é testado com o Google simulado (só a verificação do
token é trocada; o resto do fluxo roda de verdade).

## Migrações

Em `db/migrations/`, e as permissões do `painel_app` em `db/grants/`. Não
rodam sozinhas: o dono do banco roda à mão (os comentários dos arquivos ainda
falam do SQL Editor do Neon, da época em que o banco estava lá).

Ordem num banco novo: `20261028_painel_base.sql`, `20261103_painel_pipeline.sql`,
os três arquivos de `db/grants/` e, por último, `20261118_super_admin.sql`
(papel `super_admin`, travas no banco e o `GRANT DELETE` para apagar lead;
termina com SELECTs de conferência) e `20261219_leads_do_app_ady.sql`
(pedidos do app ady e os GRANTs deles).

## Integração com o app ady

`POST /api/integracao/ady/leads` recebe os leads do "Falar com especialista"
do app ady (regra em `src/lib/leadsDoAdy.ts`). Não usa sessão: o app manda
`Authorization: Bearer <CRM_LEADS_TOKEN>` (o mesmo valor configurado aqui e
no app). Sem a variável, a rota responde 503. Cada pedido (`id_externo`)
grava uma vez só; e-mail que já existe soma o pedido ao lead; sem e-mail, o
lead ganha um endereço `@sem-email.invalid` (nunca entrega). Os dados do
pedido aparecem na ficha, no bloco "Pedidos pelo app ady".
