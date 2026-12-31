# Onix — integração paralela do Grupo Zap

## Configuração (Vercel, projeto grupo-zap)
Variáveis de servidor, somente Production:
- ONIX_PUBLIC_KEY (Secret)
- ONIX_SECRET_KEY (Secret)
- ONIX_MODE=test (Config; valor padrão quando ausente é disabled)
- ONIX_CALLBACK_URL=https://zap-pessoal.life/api/onix-webhook (Config; URL HTTPS única e estável)
- ONIX_EXAMPLE_DOCUMENT (Secret; opcional, apenas o documento de teste específico fornecido/autorizado pela Onix, jamais um CPF válido aleatório). Se ausente, o modo test usa somente o exemplo que passou no validador oficial Onix; modo live exige configuração explícita do documento aprovado para produção.

Não remover NEXUSPAG_API_KEY. Não usar prefixo VITE_ para credenciais. Não colar valores em Git/chat. A implantação deve ocorrer depois de verificar as variáveis e aplicar a migração aditiva ao banco **zfkixusybzbtnvufufrm**. O config.toml do repo é antigo e aponta a outro projeto; não usar para aplicar migrations.

## Fluxo
- `disabled`: novas vendas Nexus; Onix já gerados podem receber webhooks, consultar e entregar.
- `test`: novas vendas públicas Nexus, teste da Onix apenas via painel autenticado (botão “Testar Onix (duas ofertas)”, abrir nova aba e seguir o fluxo). Nunca fallback automático ao Nexus se o resultado da Onix for ambíguo.
- `live`: novas compras normais Onix; cobranças antigas e segunda oferta da Nexus mantêm a Nexus. O preview simulado e o preview real de R$1 do painel não são alterados. Segunda oferta da Onix usa a Onix.
- Preço fixado no servidor: principal R$19,90, proteção R$7,90. Nome/e-mail/telefone/documento de exemplo foram autorizados pela Onix conforme confirmação do responsável após as rejeições de phone e document. O adaptador envia nome genérico, e-mail em domínio de exemplo reservado e exemplos literais de telefone e CPF da documentação Onix (o exemplo do texto /llms-full.txt foi recusado no validador oficial; o exemplo oferecido pelo próprio validador foi aceito em 31/12/2026; não gerar números aleatórios). A ferramenta confirma a validação do campo, não um PIX real aprovado; a aceitação pela adquirente ainda deve ser verificada. O exemplo só é usado no modo test, até configuração explícita de documento autorizado para produção. Não são dados de cliente e não são usados para contato, rastreamento ou entrega. Nenhum desses valores é enviado à Meta.
- QR Code gerado localmente com qrcode fixado em 1.5.4 a partir de pix.code; não depende do antigo campo base64 Onix nem de serviço externo.
- Pedidos e token em hash em tabela exclusiva service_role. Reserva de intenção antes da chamada: clique repetido não cria cobrança extra. Resultado incerto fica reservado para reconciliação manual (não repetir criação/fallback). PIX vencido sem evento conclusivo necessita suporte/reconciliação antes de emitir novo. Identificador de origem onix_ evita misturar com Nexus.
- Webhook valida token exclusivo, status, id, valor e moeda; atualização + enfileiramento CAPI em transação única no banco. Reenvios não reabrem fila. Notificação antes do registro retorna 503.
- Polling Onix lê somente o banco por sessão e oferta, em 6/12/20s (até 12 min), ou no retorno do banco e botão manual. Nenhuma consulta repetitiva ao gateway. Verificação manual após 5 minutos usa claim atômico e reconcilia pelo identificador, no máximo uma vez a cada 5 minutos. Se criação ficou incerta sem token/QR, é necessária reconciliação operacional antes de criar outra.
- CAPI mantém event_id np_ + id (inclui onix_ para as novas), iguais no cliente e servidor; a única origem de status onix é a tabela privada. Usa somente contexto de navegação existente, não o nome/e-mail/telefone/documento genérico. Avisos de dados pessoais ausentes nos eventos Meta não são resolvidos apenas pela troca de gateway. Verificar política de dados da Meta antes de qualquer enriquecimento.
- Teste real pelo painel gera cobrança real e pode registrar venda/conversão como ocorre no fluxo atual; não é PIX simulado.
- Reembolso/disputa impede nova entrega em Onix. Histórico da segunda oferta, cuja tabela antiga somente permite approved, é preservado (não altera a métrica legada de faturamento por reversão).
- A proteção ainda depende do pagamento principal confirmado, com sessão correspondente. Entrega não consulta a Onix diretamente.

## Testes e rollout
1. `npm ci --ignore-scripts --no-audit --no-fund`, `npm test`, `npm run build`, `node --experimental-transform-types --test tests/onixPayments.test.mjs`.
2. A instalação npm foi sincronizada com package.json; Supabase JS está fixado na versão 2.104.0, que já constava do bun.lock. A Vercel usa npm. QR server-only.
3. Aplicar apenas a nova migração após verificar o projeto e as credenciais. Validar grants e funções. Não alterar dados/políticas Nexus. Publicar em modo test, uma implantação só. Confirmar que rota pública ainda usa Nexus.
4. Pagar as 2 ofertas em modo teste; conferir confirmação, entrega, CAPI, deduplicação e consumo.
5. Somente após autorização explícita, alterar ONIX_MODE=live e publicar. Rollback para test mantém cobrança antiga pela origem; disabled impede novas Onix, mas continua recebendo/status/entrega de existentes.
6. Limitações: API real não foi acionada por testes locais, conta e credenciais precisam ser validadas; a aceitação do e-mail de exemplo deve ser confirmada na primeira cobrança. Não existe migração automática de cobranças já criadas na Nexus.
7. Se token não chegou/PIX retornou incompleto, verificar manualmente em Onix antes de reemitir. NUNCA criar nova cobrança às cegas.

Documentação: https://app.onixpayments.com.br/docs/v1/llms-full.txt e https://app.onixpayments.com.br/docs/v1/faq/polling-blocked

Diagnóstico: o adaptador enumera todas as categorias reconhecidas de erros na resposta (campos, regras detectáveis, HTTP e código do gateway), sem copiar mensagens brutas ou identificadores. Status de falha de negócio em HTTP 200 também têm diagnóstico seguro, sem retry automático. Se a API interromper no primeiro erro, os erros ainda não retornados não podem ser antecipados; pedir matriz de requisitos da conta à Onix.
