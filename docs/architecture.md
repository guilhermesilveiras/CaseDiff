# CaseDiff · Arquitetura v0.1

[Início](../README.md) · [MVP e regras de avaliação](mvp.md) · [Roadmap](roadmap.md)

**Status da Etapa 4.3** — A [API Fastify](api.md) persiste o plano confirmado. A criação da execução aciona [dispatchRun](dispatcher.md), que prepara uma tarefa por caso e lado no Firestore. A demonstração publica as tarefas em uma [fila controlável](queue.md) antes de iniciar o simulador da [máquina de estados](execution.md). O adaptador do Firebase Admin está desativado por padrão. Os workers e a implantação na nuvem continuam previstos para etapas posteriores.

## 1. Visão do sistema

Um monorepo com núcleo modular em TypeScript, API REST e funções assíncronas. A interface usa apenas a API para dados da aplicação. O backend persiste um plano antes de executar qualquer geração. O relatório pode ser reconstruído a partir de saídas já salvas.

```mermaid
flowchart TB
    Web["Flutter Web · Firebase Hosting"] -->|"Login"| Auth["Firebase Auth"]
    Web -->|"HTTPS /api/v1 · token"| API["Cloud Run · Node.js, TypeScript, Fastify"]
    API -->|"Valida proprietário e persiste plano"| DB[("Cloud Firestore")]
    DB -->|"Novo documento de execução"| D["Cloud Function · dispatchRun"]
    D -->|"Uma tarefa por caso e lado"| O[("Firestore · dispatches")]
    O --> Pub["publishRunTasks"]
    Pub -->|"Demonstração e testes"| L["Fila em memória"]
    Pub -.->|"Firebase Admin"| Q["Cloud Tasks"]
    Q -.->|"Invocação autenticada"| W["Cloud Function · evaluateSide"]
    W <-->|"Reserva e salva resultado"| DB
    W -->|"Texto, instrução e esquema"| P["Simulador ou Gemini"]
    R["Cloud Function agendada · reconcileRuns"] -->|"Recupera pendências"| DB
    R -->|"Reenvia tarefas ainda não iniciadas"| Q
    API -->|"Progresso, relatório e replay"| Web
```

### Responsabilidades e decisões

| Componente | Responsabilidade | Por que usá-lo |
| --- | --- | --- |
| Flutter Web e Firebase Hosting | Login, importação, comparação e inspeção por campo | Uma interface acessível no navegador e uma base para uma futura versão móvel |
| Fastify no Cloud Run | REST, autenticação, autorização, planejamento, consulta e replay | O mesmo servidor Node.js roda localmente e em contêiner. O processo HTTP termina sem esperar pelo modelo. |
| Cloud Functions para Firebase, 2ª geração | Despachar tarefas, executar um lado do teste e recuperar trabalho abandonado | Isola o tempo de geração da API, com um limite explícito de paralelismo |
| Cloud Tasks | Regular a velocidade de chamadas e repetir entregas seguras | A fila tem um consumidor definido. Não precisamos distribuir o mesmo evento para vários serviços. |
| Firestore | Guardar versões, planos, progresso e resultados | Leituras por projeto e execução, pequenas transações e consulta de pendências |
| Secret Manager e Cloud Logging | Segredos por função e diagnóstico por execução | A chave do provedor fica restrita ao worker. A investigação usa identificadores em vez do conteúdo de prompts. |

O [Firebase Hosting pode encaminhar HTTPS para o Cloud Run](https://firebase.google.com/docs/hosting/cloud-run). A rota `/api/**` precede a regra de navegação do Flutter. A resposta de criação será `202 Accepted`, com ID e URL do status. O painel consulta o status a cada três segundos enquanto estiver visível, reduz a frequência em caso de erro e para no estado final. Os detalhes são carregados sob demanda.

### Limites internos

| Caminho | Conteúdo |
| --- | --- |
| `apps/web` | Flutter, navegação, autenticação e cliente HTTP |
| `apps/api` | Rotas Fastify, validação de acesso e OpenAPI |
| `apps/functions` | Gatilho de criação de execuções e persistência das tarefas. Consumidores e reconciliação agendada entram nas próximas etapas. |
| `packages/core` | Comparação, política de seleção, expansão do plano em tarefas, máquina de estados, parecer e replay. Funções puras sem Firebase ou LLM. |
| `packages/contracts` | Esquemas JSON versionados, validação de requisições e respostas |
| `packages/adapters` | Arquivos, inicialização local do Firebase Admin SDK, fila controlável e adaptador do Cloud Tasks |
| `scripts` | Comandos de avaliação, planejamento, replay e experimento local |
| `examples` | Suítes sintéticas e respostas congeladas de teste |

A API e a função `dispatchRun` compartilham os contratos e a regra que identifica cada item por caso e lado. O núcleo recebe valores e devolve resultados. A função cuida do acesso ao Firestore. O Flutter vai consumir o contrato HTTP.

## 2. Um ciclo de execução

1. **Preparar.** O servidor valida a suíte. Durante a prévia, calcula o plano e devolve um hash sobre versão, prompts, provedor, parâmetros, histórico, seleção, orçamento e versão da política. A prévia não chama o modelo.
2. **Confirmar.** O cliente envia a configuração, o hash confirmado e uma chave de idempotência. Após autorizar o usuário, resolver primeiro a chave. Uma repetição idêntica retorna a execução original mesmo que o histórico já tenha mudado. Para uma chave inédita, se o plano mudou, a API devolve conflito e pede nova prévia. A transação verifica novamente a chave e grava a chave, o documento da execução e até 100 itens pequenos, um por caso e lado. Cada item começa em `PENDING`.
3. **Despachar.** O evento de criação da execução dispara `dispatchRun`. A função relê a execução atual e verifica o plano, o prazo e os itens pendentes. Uma transação grava a coleção `dispatches` e o contador `tasksPrepared`. Essa caixa de saída persistente, ou *outbox*, guarda apenas os IDs de projeto, execução e caso, além do lado. Após o commit, `publishRunTasks` valida o lote e chama `enqueue` para cada tarefa. Se a publicação parar no meio, o produtor pode repetir o lote com os mesmos identificadores.
4. **Reservar.** O worker lê a entrada e a configuração. Antes da geração, em uma transação, exige item `PENDING`, execução ativa, prazo válido e saldo de tentativa. Marca `STARTED`, grava um identificador da tentativa, o prazo e consome uma unidade do orçamento. Se o item já foi reservado ou finalizado, encerra sem chamar o modelo.
5. **Executar.** Fora da transação, fazer uma única chamada com timeout, sem retentativas automáticas do SDK. Enviar ao modelo somente instruções, esquema e entrada. [Saída estruturada](https://ai.google.dev/gemini-api/docs/structured-output) ajuda a produzir JSON, mas a validação dos fatos usa o gabarito local.
6. **Concluir.** Aceitar somente a tentativa ativa. Em uma transação, persistir o resultado, metadados e incremento único do progresso. Contar também as saídas válidas. O último item terminal leva a execução a `FINISHED`. Se todos os itens de um plano Full forem válidos, marcar a execução como elegível para histórico e replay. Uma resposta atrasada não altera uma decisão já encerrada.
7. **Comparar.** Com até 50 pares, a API pode agrupar os itens em memória sob demanda e aplicar a versão do avaliador registrada. Não precisa de um agregador distribuído. O replay lê as mesmas saídas e grava apenas a configuração do experimento e as métricas.

### Estados e falhas

**Implementado na Etapa 4.1** — A função pura `transition` recebe o estado da execução, o de um item e um evento. Uma entrega repetida ou uma resposta de outra tentativa preserva o estado atual. A primeira conclusão de cada lado incrementa `completed`. O último lado encerrado leva a execução a `FINISHED`.

O simulador grava o início do lote em uma transação e a conclusão em outra. Ele confere o prazo da execução nas duas fases usando um relógio injetável. Uma execução já vencida na fila pode encerrar todos os itens sem iniciar tentativas. Os IDs determinísticos pertencem ao simulador de respostas imutáveis. A reserva individual sob concorrência, os workers e a reconciliação periódica ficam para as próximas subetapas.

**Implementado na Etapa 4.3** — A fila em memória limita a duas entregas simultâneas e dois inícios por segundo, incluindo novas tentativas. Se faltar confirmação, a primeira repetição aguarda um segundo e a segunda aguarda dois. Após três entregas sem confirmação, a fila local sinaliza `EXHAUSTED`. Esse resultado é do transporte. O item permanece sob responsabilidade da máquina de estados. A confirmação da fila também não consome orçamento. O worker precisará conferir a reserva antes de qualquer chamada ao provedor.

- **Execução** — `QUEUED → RUNNING → FINISHED`. O reconciliador também pode encerrar uma execução que excedeu o prazo. `FINISHED` indica fim do processamento. O parecer de qualidade é calculado separadamente.
- **Item** — `PENDING → STARTED → RECEIVED | ERROR | UNKNOWN`. Os que expiram ainda em `PENDING` vão para `ERROR`. `RECEIVED` permite saída inválida, identificada pelo avaliador.
- **Parecer** — `BLOCK`, `INCONCLUSIVE`, `REVIEW` ou `PASS`, conforme a [ordem de decisão](mvp.md#3-como-avaliar-uma-versão).

| Falha | Comportamento esperado |
| --- | --- |
| Dois cliques em iniciar | A mesma chave no mesmo projeto retorna o mesmo ID. Corpo diferente com a mesma chave resulta em conflito. |
| Banco confirmou, mas o despacho falhou | Uma função agendada procura execuções abertas e reenfileira itens ainda pendentes após o intervalo de tolerância. |
| Entrega repetida ou B chega antes de A | Identidade estável por execução, caso e lado. Resultado independente da ordem de chegada. |
| Falha temporária antes da reserva | A fila pode repetir a entrega com espera crescente e limite de tentativas. |
| Falha do provedor após iniciar | Erro confirmado vira `ERROR`. Timeout ou resposta perdida vira `UNKNOWN`. Não reenviar automaticamente uma chamada possivelmente cobrada. |
| Worker morre depois da reserva | O reconciliador encerra a tentativa vencida como `UNKNOWN`. O relatório informa a lacuna. Nova comparação exige confirmação. |
| Modelo devolve JSON malformado | Preservar evidência limitada e indicar falha de contrato. Evitar reexecução que esconda a falha original. |

Essa abordagem privilegia controle de custo. Existe uma janela entre reservar a tentativa e efetuar a chamada. Uma queda nesse intervalo pode consumir uma vaga do orçamento sem gerar resultado. Não há garantia de execução exatamente uma vez no provedor externo.

**Parâmetros iniciais para testes** — Duas tarefas simultâneas, até duas entregas por segundo, três tentativas de entrega antes da reserva, timeout do provedor de 30 s, reserva máxima de 90 s, reconciliação a cada dois minutos e prazo de 40 minutos por execução. Registrar e ajustar após ensaios. Com 100 tarefas de 30 s e duas em paralelo, apenas as chamadas podem consumir 25 minutos.

Essas decisões decorrem das garantias de [Cloud Tasks](https://docs.cloud.google.com/tasks/docs/common-pitfalls), dos [eventos do Firestore](https://firebase.google.com/docs/functions/firestore-events) e da possibilidade de [repetição de transações](https://firebase.google.com/docs/firestore/manage-data/transactions). Nunca efetuar um efeito externo dentro da função de transação. A [função agendada](https://firebase.google.com/docs/functions/schedule-functions) também precisa tolerar sobreposição.

## 3. Modelo de dados

Cada caminho abaixo é relativo a `projects/{projectId}`, salvo o primeiro.

| Documento | Campos principais | Acesso dominante |
| --- | --- | --- |
| `projects/{projectId}` | ownerUid, name, createdAt | Listar projetos do usuário |
| `suiteVersions/{versionId}` | suiteId, revision, schema, contentHash, caseCount, createdAt | Ler uma versão imutável |
| `suiteVersions/{versionId}/cases/{caseId}` | position, input, expected, tags, criticalFields | Planejar e avaliar um caso |
| `suiteVersions/{versionId}/recordings/{caseId}` | caseId, a, b | Recuperar respostas do simulador após a confirmação |
| `history/{signature}` | suiteId, revision, runId, failedCaseIds | Ler a última execução completa elegível, atualizada junto com a conclusão |
| `requests/{keyHash}` | requestHash, runId, createdAt | Resolver repetição de pedido por usuário e chave |
| `runs/{runId}` | versionId, prompts, configurações, preços, plano congelado, status, contadores, assinatura, elegibilidade, prazo e nextCheckAt | Consultar progresso e histórico |
| `runs/{runId}/items/{itemId}` | caseId, side, status, attemptId, expiresAt, output, usage, latencyMs, errorCode | Reservar tentativa e montar pares |
| `runs/{runId}/dispatches/{itemId}` | projectId, runId, caseId, side | Preservar a tarefa para repetir a publicação com um identificador estável |
| `runs/{runId}/replays/{replayId}` | política, semente, orçamento, casos selecionados, métricas e IDs perdidos | Auditar uma simulação |

Um documento global `usageDays/{utcDate}` conta as tentativas reais reservadas no dia UTC para a conta operadora. O mesmo commit que marca um item real como `STARTED` incrementa esse contador. Ao atingir a cota, concluir os itens afetados com `ERROR` e o motivo `DAILY_LIMIT`. Simulação e replay não alteram a cota.

Os IDs de item derivam da tupla caso e lado. Os documentos de execução referenciam a versão imutável e contêm apenas IDs e justificativas curtas para os casos. A comparação por campo é derivada. Nunca concentrar os textos e as respostas de toda a suíte em um documento. O [limite por documento do Firestore é 1 MiB](https://firebase.google.com/docs/firestore/quotas).

**Consultas e índices**

O arquivo [firestore.indexes.json](../firestore.indexes.json) inclui as consultas de projetos e execuções, além das exclusões para dados grandes. As listas usam data de criação e ID para desempate. O documento de histórico usa uma assinatura da versão imutável, do provedor `fixture` e da versão do avaliador. Na simulação, os prompts vêm da versão e os parâmetros do provedor são fixos. O replay HTTP usa o cenário sem histórico para evitar que a própria referência entre na seleção. A consulta de recuperação por prazo será usada pela fila da Etapa 4.

- Projetos por `ownerUid` e `createdAt` decrescente. Histórico por `versionId` e `createdAt` decrescente na coleção do projeto.
- Última referência comparável por assinatura de suíte, provedor, configuração e avaliador, restrita a execuções Full concluídas com pares válidos. Congelar o ID antes da seleção. Sem referência, usar apenas tags e criticidade.
- Recuperação por grupo de coleções `runs`, filtrando estado aberto e ordenando por `nextCheckAt`. Revalidar estado no banco antes da ação.
- Excluir de índices os textos, schemas, resultados, prompts e mapas de plano que não participem das consultas. Manter definições de índices versionadas e testar em staging. O contador por execução é aceitável com o limite inicial de concorrência e deverá ser medido antes de aumentá-lo.

## 4. API REST

Prefixo `/api/v1`. As listas usam cursor. O contrato OpenAPI em `GET /openapi.json` descreve os corpos, exemplos sintéticos e os erros. A API local aceita apenas o provedor `fixture`. A confirmação devolve `202` e o caminho da execução no cabeçalho `Location`.

| Método e recurso | Resultado |
| --- | --- |
| `POST /projects` e `GET /projects` | Criar projeto privado e listar os próprios projetos |
| `POST /projects/{id}/suite-versions` | Validar e importar uma nova versão de forma atômica |
| `GET /projects/{id}/suite-versions` e `GET /projects/{id}/suite-versions/{versionId}` | Listar versões e inspecionar casos |
| `POST /projects/{id}/plans` | Simulação do plano com hash, orçamento e explicações |
| `POST /projects/{id}/runs` | Confirmar plano com `Idempotency-Key`. Devolver ID e endereço de acompanhamento |
| `GET /projects/{id}/runs` e `GET /projects/{id}/runs/{runId}` | Histórico e progresso resumido |
| `GET /projects/{id}/runs/{runId}/report` | Parecer, evidências por campo, uso e falhas em JSON |
| `POST /projects/{id}/runs/{runId}/replays` | Simular seleção com resultados completos existentes. Sem chamar o provedor. |
| `GET /projects/{id}/runs/{runId}/replays/{replayId}` | Reabrir o experimento salvo |

Erros relevantes — `401` para token inválido, `404` para recurso ausente ou de outro usuário, `409` para conflito de chave, plano desatualizado ou replay incompatível, `422` para contrato inválido ou orçamento insuficiente e `429` para cota excedida. Respostas privadas com `Cache-Control: private, no-store`.

## 5. Operação e ambientes

**Acesso.** O backend [verifica o ID token do Firebase](https://firebase.google.com/docs/auth/admin/verify-id-tokens) e valida o proprietário do projeto em todas as rotas. Bloquear acesso direto dos clientes ao Firestore. O [Admin SDK ignora as regras de segurança do cliente](https://firebase.google.com/docs/firestore/security/rules-conditions), portanto a autorização da API e os testes entre usuários são obrigatórios. Separar identidades da API, despachante e worker. Restringir a invocação do worker à identidade da fila.

**Custos e privacidade.** Usar somente dados sintéticos na demonstração. Provedor real desativado por padrão e restrito à conta operadora, com cota diária de tentativas verificada em transação junto com a reserva da execução. A credencial vem do [Secret Manager](https://firebase.google.com/docs/functions/config-env). Não registrar tokens, textos ou respostas em logs. Quando o uso vier incompleto, mostrar custo desconhecido. Registrar a tabela de preços utilizada e distinguir [consumo de tokens](https://ai.google.dev/gemini-api/docs/tokens) de gastos de infraestrutura.

**Diagnóstico.** Logs estruturados com runId, itemId, etapa, tentativa, duração e código de erro. Acompanhar tempo de fila, latência p95, itens sem confirmação, falhas do provedor, duplicatas descartadas e tentativas consumidas. Para cada incidente, conseguir localizar a operação afetada sem expor entradas.

| Ambiente | Serviços e validação |
| --- | --- |
| Local e CI | Fastify local, [emuladores Firebase](https://firebase.google.com/docs/emulator-suite), simulador e fila controlável para gerar falhas. Nenhuma chave de modelo é necessária. |
| Staging privado | Um projeto Firebase/GCP separado. Verificar IAM, índices, limites e entregas reais de [funções de fila](https://firebase.google.com/docs/functions/task-functions). Testar o modelo com uma suíte pequena e consentimento explícito para custo. |
| Portfólio | Hospedagem opcional com exemplos sintéticos e respostas gravadas. Sem liberar o consumo de uma credencial paga a visitantes. |

O deploy exige faturamento habilitado para [Cloud Run](https://firebase.google.com/docs/hosting/cloud-run) e [Cloud Functions](https://firebase.google.com/docs/functions/get-started). [Alertas de orçamento não interrompem automaticamente o consumo](https://docs.cloud.google.com/billing/docs/how-to/budgets). Manter staging como etapa separada do desenvolvimento local.

## 6. Quando ampliar

- Adotar Cloud Storage quando arquivos ou respostas maiores justificarem armazenamento de objetos.
- Adotar BigQuery quando análises cruzadas de muitas execuções exigirem varreduras caras no Firestore.
- Avaliar Pub/Sub quando houver mais de um consumidor independente de resultados. Manter Cloud Tasks para o envio controlado de trabalho.
- Avaliar infraestrutura como código antes de replicar ambientes permanentes. Não exigir infraestrutura remota para executar o primeiro teste.
