# CaseDiff · Roadmap de desenvolvimento

[Início](../README.md) · [Escopo do MVP](mvp.md) · [Arquitetura](architecture.md)

**Meta da v0.1** — Uma pessoa consegue comparar dois prompts, explicar uma regressão por campo e verificar, por replay, o que perderia com um orçamento menor. O fluxo de demonstração funciona sem chave de IA. Um teste privado valida o caminho com provedor real.

## Plano de entrega

Estimativas de esforço para uma pessoa, com familiaridade em backend e aprendizado pontual de Firebase e Flutter. A 15–20 horas semanais, reservar aproximadamente **4 a 7 semanas**. Não há data externa assumida. A primeira demonstração fica pronta antes da infraestrutura cloud.

| Etapa | Entrega verificável | Horas | Acumulado |
| --- | --- | ---: | ---: |
| 0 | Contratos, primeiros exemplos e CI | 3–4 | 3–4 |
| 1 | Comparação local e parecer em JSON | 8–12 | 11–16 |
| 2 | Seleção por risco e replay com orçamento | 7–10 | 18–26 |
| 3 | API autenticada, versões e planos | 9–13 | 27–39 |
| 4 | Execução assíncrona e recuperação | 12–16 | 39–55 |
| 5 | Flutter Web e demonstração ponta a ponta | 11–16 | 50–71 |
| 6 | Integração Gemini e contabilidade de uso | 8–12 | 58–83 |
| 7 | Validação em staging, experimento e publicação preparada | 8–12 | 66–95 |

As faixas são hipóteses de planejamento, sem incluir espera por acessos, revisões externas ou publicação em lojas. Reestimar após os marcos A e B.

## Marco A · Provar o valor localmente

### 0. Contratos e dados de referência

- [x] Preparar o monorepo TypeScript, configuração estrita, testes e GitHub Actions para lint, compilação e testes sem segredos.
- [x] Definir os formatos versionados de suíte, saídas gravadas e relatório. Documentar limites e erros de validação.
- [x] Criar primeiros casos sintéticos de vagas e reuniões de equipe. Rotular gabaritos e criticidade antes de preparar as respostas A/B.

**Como verificar** — Na raiz, executar `npm ci` e `npm run check`. Os [contratos da Etapa 0](contracts.md) descrevem os exemplos, as validações locais e a separação entre a estrutura do arquivo e a qualidade das respostas. O workflow do GitHub Actions está configurado para push e pull request.

**Critério de saída** — A CI aceita os exemplos válidos e rejeita IDs repetidos, tipos incorretos, campos críticos inexistentes e arquivos além dos limites.

### 1. Motor de comparação

- [x] Implementar validação de contrato, comparação por campo e agregação por caso.
- [x] Aplicar precedência dos pareceres. Separar saída inválida, erro de transporte e erro factual.
- [x] Construir execução local por comando interno e exportação JSON. Completar as suítes de 24 e 12 casos.

**Como verificar** — Executar `npm run evaluate -- examples/job-listings --case canada-only` para observar o empate. Remover `--case canada-only` para avaliar todos os anúncios. Usar `npm run evaluate -- examples/meeting-notes` para a segunda suíte. A [documentação do motor](evaluation.md) explica a contagem e a exportação. A seleção manual serve para inspecionar casos específicos.

**Critério de saída** — Reproduzir o empate de 2/3 do [exemplo de aceitação](mvp.md#3-como-avaliar-uma-versão) com bloqueio pela regressão geográfica. Trocar a ordem dos casos não altera o parecer. O mesmo motor avalia a segunda suíte sem código por domínio.

### 2. Seleção e replay

- [x] Implementar seleção completa, por risco e aleatória para controle. Preservar os casos obrigatórios e registrar o motivo de cada inclusão.
- [x] Separar os dados disponíveis no planejamento das respostas usadas para medir a seleção.
- [x] Implementar replay offline, com parâmetros, IDs perdidos, cobertura, custo estimado e detecção de regressões.

**Como verificar** — Rodar `npm run check` para validar o [exemplo de dez casos](../tests/selection.test.ts). Usar `npm run benchmark` para reproduzir o [experimento com as duas suítes](selection.md). Com metade dos pares, a mediana da política por risco superou o controle em vagas e ficou abaixo dele em reuniões. Os dados são sintéticos.

**Critério de saída** — O exemplo de 10 casos detecta 2 de 3 regressões usando 4 pares e indica o caso perdido. Repetir a mesma semente reproduz a seleção. Replay faz zero chamadas externas. Orçamento insuficiente para casos críticos interrompe o plano antes de gerar.

**Demonstração A** — Depois de observar o empate em `canada-only`, executar `npm run replay -- examples/job-listings --budget 17 --tag geography --tag currency --seed 42`. A política por risco mantém o bloqueio, mas perde as regressões de `europe-only` e `remote-argentina`.

**Revisão do Marco A** — A demonstração local está completa. A próxima etapa pode reaproveitar o planejador e o motor de replay. Mantemos a faixa inicial de 9 a 13 horas para a Etapa 3, com atenção à autorização por projeto e à identificação confiável de execuções anteriores.

## Marco B · Entregar o fluxo inteiro com dados sintéticos

### 3. API e persistência

- [x] Implementar Fastify e OpenAPI, token Firebase Auth, autorização por projeto e integração com os emuladores.
- [x] Persistir versões imutáveis, casos e histórico. Definir consultas e índices.
- [x] Implementar prévia, hash de confirmação e criação idempotente. Disponibilizar status, relatório e replay.

**Como verificar** — Com Node 22.12+ ou 24 e Java 21+, rodar `npm run check` e `npm run test:api`. O comando `npm run demo:api` demonstra o [fluxo HTTP](api.md) com uma conta temporária, respostas gravadas e dois pedidos de confirmação idênticos. O simulador da Etapa 3 conclui os itens nos emuladores. O despacho automático continua na Etapa 4.

**Critério de saída** — Duas solicitações iguais retornam o mesmo runId. Outra configuração com a mesma chave retorna conflito. Um segundo usuário não consegue consultar nem alterar o projeto do primeiro. Uma nova versão da suíte preserva os relatórios antigos.

### 4. Execução assíncrona

- [x] 4.1 · Modelar os estados de execução e de item, integrar o simulador ao Firestore e testar transições, duplicatas, expiração e respostas tardias com relógio controlado.
- [x] 4.2 · Acionar o dispatcher na criação de execuções e persistir as tarefas em uma transação idempotente.
- [x] 4.3 · Definir o contrato da fila, publicar a outbox e testar entregas com relógio virtual e o adaptador do Firebase Admin.
- [ ] 4.4 · Implementar os workers com simulador, limites de concorrência e logs estruturados.
- [ ] 4.5 · Reservar tentativas individuais em transação e proteger o orçamento sob concorrência.
- [ ] 4.6 · Reconciliar tarefas abandonadas, tratar prazos e limitar novas entregas.
- [ ] 4.7 · Validar a resiliência do fluxo integrado com entregas duplicadas, interrupções antes e depois da reserva, fechamento fora de ordem e respostas tardias.

**Como verificar a Etapa 4.1** — Rodar `npm run check`, `npm run test:api` e `npm run demo:api`. Na demonstração, acompanhar os estados `QUEUED → RUNNING → FINISHED` e o parecer `BLOCK`. A [documentação das transições](execution.md) explica por que uma execução pode terminar com falhas.

**Como verificar a Etapa 4.2** — Rodar os mesmos comandos. A demonstração aguarda o [dispatcher](dispatcher.md) preparar 48 tarefas para 24 pares antes de iniciar o simulador. Os testes verificam o gatilho real nos emuladores, repetição do evento, concorrência, prazo vencido e o limite de 100 tarefas.

**Como verificar a Etapa 4.3** — Rodar `npm run check`, `npm run test:api` e `npm run demo:api`. Conferir que a [fila local](queue.md) aceita 48 tarefas, identifica 48 duplicatas na segunda publicação e realiza 49 entregas após uma confirmação perdida. A execução continua em `QUEUED` com zero itens concluídos até o simulador começar. O teste do SDK usa um servidor HTTP local. A validação no Cloud Tasks continua na Etapa 7.

**Critério de saída** — Executar a suíte limite de 50 casos. Entregas duplicadas não aumentam os 100 itens finais nem o teto de 100 tentativas. Uma operação sem confirmação termina sinalizada e o relatório continua acessível. Nenhum run permanece aberto indefinidamente nos testes com relógio simulado.

### 5. Interface Flutter Web

- [ ] Construir as três telas do MVP, com resultados filtráveis por gravidade e estado.
- [ ] Exibir o plano antes de confirmar, atualizar o progresso e reabrir uma execução após recarregar a página.
- [ ] Exibir A, B e gabarito lado a lado, com identificação textual de falhas. Disponibilizar download JSON e replay com orçamentos diferentes.

**Critério de saída** — No ambiente local, entrar, selecionar uma suíte, iniciar a comparação, recarregar, localizar a regressão crítica e fazer replay sem credencial paga. Verificar largura de celular e desktop, navegação por teclado, estados vazios, falhas e carregamento.

**Demonstração B** — Esse já é o recorte utilizável para o portfólio se o tempo estiver curto. Identificar o ambiente como simulação e manter os resultados de IA real separados.

## Marco C · Validar o uso real e preparar a v0.1

### 6. Provedor real

- [ ] Integrar um único modelo Gemini, parametrizado pelo backend, com esquema de resposta, timeout e limites de tokens. Desligar retries automáticos da biblioteca.
- [ ] Separar credenciais por ambiente, habilitar acesso por operador e configurar cotas por execução e por dia.
- [ ] Registrar modelo, parâmetros, hashes, preço de referência, latência e consumo informado. Tratar metadados ausentes.

**Critério de saída** — Em ambiente privado autorizado, executar primeiro dois casos com limite de quatro gerações. Conferir o conteúdo enviado sem expor o gabarito e comparar consumo reportado com o relatório. Forçar timeout e resposta inválida no simulador. Deixar o modo de demonstração funcional sem a chave.

### 7. Experimento e preparação de lançamento

- [ ] Validar em staging a integração real de Hosting, Cloud Run, Firestore, Auth, Cloud Tasks e Functions. Verificar IAM, índices, isolamento entre usuários e recuperação de falhas.
- [ ] Rodar o protocolo experimental a seguir. Registrar limitações, decisões de custo e uma investigação de falha reproduzível.
- [ ] Preparar README em inglês com instruções locais testadas, diagrama atualizado, captura do relatório, vídeo curto, licença escolhida e changelog. Revisar dados e segredos antes de qualquer publicação.

**Critério de saída** — Uma instalação limpa consegue rodar a demonstração pelos passos documentados. O relatório do experimento aponta para versões e sementes reproduzíveis. A execução privada com Gemini está validada. Publicar no GitHub e manter uma demo hospedada são decisões independentes.

## Protocolo para avaliar a seleção

1. Congelar um histórico anterior separado ou declarar explicitamente o cenário sem histórico. Fixar tags, casos críticos e política antes de abrir os resultados de referência.
2. Guardar uma execução completa comparável por suíte. Usar primeiro saídas sintéticas com regressões conhecidas. Identificar experimentos com modelo real separadamente.
3. Simular 25%, 50%, 75% e 100% dos pares, arredondando para baixo. Marcar como inviável qualquer orçamento que exclua obrigatórios. Não alterar silenciosamente o valor.
4. Para cada orçamento viável, comparar seleção por risco e aleatória com as mesmas 20 sementes documentadas. Medir a influência da política também nos casos opcionais, já que os obrigatórios entram em ambos os grupos.
5. Publicar contagens, mediana e amplitude de detecção, casos perdidos, chamadas evitáveis e estimativas de custo. Exibir separadamente erros de contrato e operacionais. Com 100% do orçamento, ambos devem recuperar todas as regressões observadas.
6. Documentar inclusive resultados desfavoráveis. Vinte sementes sobre as mesmas respostas medem variação da seleção. Elas não equivalem a vinte execuções independentes do modelo.

## Depois da v0.1

| Versão indicativa | Próximo problema | Condição para avançar |
| --- | --- | --- |
| v0.2 | CLI, códigos de saída e integração de CI em repositórios externos | Contrato de relatório estável e autenticação de automação definida |
| v0.3 | Repetições, variação entre execuções e segundo provedor | Evidência de que a variabilidade afeta decisões de aprovação |
| v0.4 | Converter falhas reais em casos com anonimização e revisão humana | Fluxo de consentimento, limpeza e retenção definido |
| Pesquisa | Priorizar por histórico, custo e similaridade | Histórico suficiente e controle aleatório reproduzível para comparar resultados |
