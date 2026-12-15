# CaseDiff · Escopo do MVP v0.1

[Início](../README.md) · [Arquitetura](architecture.md) · [Roadmap](roadmap.md)

**Decisão que o produto apoia** — Posso substituir o prompt atual pelo candidato? Que erros eu deixaria passar se executasse apenas parte da suíte?

**Usuário inicial** — Desenvolvedor que mantém um extrator de dados estruturados e já conhece a saída correta para alguns exemplos. Um projeto pertence a um usuário. A interface e os relatórios do produto serão em inglês.

## 1. Experiência mínima

1. O usuário entra, abre um projeto de demonstração ou importa uma suíte JSON validada.
2. Informa dois prompts, A (atual) e B (candidato). Ambos recebem o mesmo texto, esquema, modelo e parâmetros. O gabarito fica fora da requisição ao modelo.
3. Escolhe simulação local ou provedor real habilitado. Vê o plano antes de iniciar, com casos incluídos, motivos, chamadas máximas e uma projeção de custo quando disponível.
4. Executa a suíte completa ou a seleção por orçamento. Pode sair e voltar sem reiniciar o trabalho.
5. Lê o parecer, investiga uma divergência e baixa o relatório JSON. Se a execução for completa, experimenta outros orçamentos sem chamar o modelo novamente.

### Três telas

| Tela | Ação principal | Informação indispensável |
| --- | --- | --- |
| Projects & Suites | Abrir exemplos ou importar uma versão | Validação por linha/campo, total de casos e críticos |
| New Comparison | Configurar A e B e confirmar o plano | Modo, tags afetadas, orçamento, motivos de seleção e custo projetado |
| Run Report | Decidir e investigar | Progresso, cobertura, parecer, campo esperado/A/B, erros operacionais e replay |

## 2. Contrato do primeiro experimento

| Objeto | Escopo aceito |
| --- | --- |
| Suíte | Versão imutável com nome, esquema e 1 a 50 casos. Alterações geram nova versão. Até 512 KiB por importação. |
| Caso | ID único, texto sintético, tags, gabarito completo e lista de campos críticos. Até 8 KiB de entrada e 8 KiB por gabarito. |
| Esquema | Objeto plano com até 20 campos nomeados. Tipos string, number, boolean e null quando permitido. Chaves obrigatórias e sem extras. Sem listas ou objetos aninhados por enquanto. |
| Prompts | Instrução A e instrução B, até 4 KiB cada. O sistema insere a entrada como conteúdo separado. Sem execução de código ou ferramentas externas. |
| Execução | Uma geração por lado e por caso selecionado. Mesma configuração nos dois lados. Limite inicial de 8 KiB por saída armazenada. |
| Provedor | Simulador local com respostas gravadas e um adaptador opcional para Gemini. Configuração e versão do avaliador ficam congeladas na execução. |

O simulador reproduz respostas conhecidas para pares de prompts de exemplo. Não finge gerar novas respostas para prompts arbitrários. Suítes próprias em modo local precisam fornecer os pares A/B gravados, separados do gabarito.

### Dados de demonstração

- **Job Listings** — 24 anúncios sintéticos com restrições geográficas, modalidade, experiência mínima, moeda e faixa salarial. Inclui casos com informações ausentes ou negadas.
- **Meeting Notes** — 12 reuniões sintéticas com duas pessoas, tarefas, datas corrigidas e informações omitidas. Campos como `design_owner` e `review_day` verificam se a extração preserva cada atribuição.

As duas suítes atingiram esses totais na revisão 2. Os anúncios incluem valores salariais e experiência como contexto. O gabarito de vagas avalia somente modalidade remota, elegibilidade global e moeda. Cada suíte declara seus próprios campos no [contrato v1](contracts.md). Nenhum domínio precisa de condicionais no motor.

## 3. Como avaliar uma versão

A referência é sempre o **gabarito revisado por uma pessoa**. Uma diferença textual entre A e B, sozinha, não prova regressão. Comparamos tipos e valores exatos após remover espaços externos das strings. Não convertemos valores entre tipos. Ausência de informação deve ser rotulada explicitamente com null quando o esquema permitir.

| A versus gabarito | B versus gabarito | Resultado |
| --- | --- | --- |
| Correto | Correto | Acerto mantido |
| Correto | Incorreto | Regressão |
| Incorreto | Correto | Correção |
| Incorreto | Incorreto | Erro persistente |

Exemplo de aceitação para o anúncio “Remote within Canada, CAD 80,000”.

| Campo | Esperado | A | B | Resultado |
| --- | --- | --- | --- | --- |
| remote | true | true | true | Acerto mantido |
| worldwide | false | false | true | Regressão crítica |
| currency | CAD | USD | CAD | Correção |

A e B acertam dois de três campos. O parecer é **BLOCK**. A correção da moeda não compensa a quebra do requisito geográfico.

### Regras do parecer automático

1. **BLOCK** se B tiver saída fora do contrato ou errar qualquer campo crítico observado, inclusive um erro persistente. Indicar também se faltam resultados.
2. **INCONCLUSIVE** se faltar uma comparação planejada por falha operacional ou se A não permitir comparação válida e não houver bloqueio conhecido.
3. **REVIEW** se houver regressão não crítica ou se o plano tiver avaliado apenas parte da suíte.
4. **PASS** somente com cobertura integral, todos os pares válidos, nenhuma regressão e nenhum erro crítico em B. Erros não críticos persistentes continuam visíveis.

Aplicar a primeira regra correspondente. Uma saída recebida com JSON inválido é uma falha de contrato, contabilizada uma vez por saída. Não inventar divergências para campos que não puderam ser comparados. Timeout, indisponibilidade e recusa do provedor são falhas operacionais. Separar total planejado, pares recebidos, pares comparáveis e campos avaliados em todos os relatórios.

| Cenário de teste | Parecer esperado | Explicação apresentada |
| --- | --- | --- |
| A e B válidos em toda a suíte, sem regressão nem erro crítico | PASS | Comparação completa |
| Só 4 de 10 casos foram selecionados e todos passaram | REVIEW | Os seis casos omitidos não foram avaliados |
| A correto e B erra um campo não crítico | REVIEW | Identificar o campo que piorou |
| B devolve JSON inválido | BLOCK | Contrato quebrado, sem fabricar resultados por campo |
| O provedor não confirma uma chamada e nenhum bloqueio foi observado | INCONCLUSIVE | Resultado operacional desconhecido |
| Um caso tem regressão crítica e outro sofre timeout | BLOCK | Mostrar o erro crítico e sinalizar cobertura incompleta |

## 4. Seleção por risco e orçamento

O limite efetivo é o número de tentativas de geração, fácil de verificar mesmo com múltiplos workers. Cada par reserva duas tentativas. Um orçamento de 17 permite 8 pares. O saldo ímpar fica sem uso. Dinheiro é uma estimativa com base na tabela de preços salva, nos tokens e nos limites de saída. Não constitui teto de faturamento da nuvem.

**Full** executa todos os casos e exige orçamento compatível. **Selected** usa a política reproduzível abaixo.

1. Incluir todos os casos com campos críticos. Se não couberem, rejeitar o plano antes de chamar o provedor.
2. Entre os demais, priorizar primeiro os que falharam na última execução completa comparável já encerrada antes do planejamento e, em seguida, o número de tags em comum com a mudança declarada. Sem histórico, começar pelas tags. Desempatar por ID.
3. Se houver pelo menos duas vagas opcionais e nem todos os casos couberem, reservar uma dessas vagas para amostragem pseudoaleatória entre os que ficariam de fora. Fixar a semente. Preencher as outras vagas pela ordem de prioridade.
4. Congelar os IDs, as justificativas, a semente, a versão da política, as tags e a referência histórica utilizada. O plano nunca consulta os resultados da própria execução para escolher casos.

### Replay e validação do diferencial

Usar uma execução Full com todos os pares comparáveis como referência. O replay aplica diferentes planos aos resultados já armazenados. Não faz chamadas ao modelo. Comparar a política com uma amostra aleatória que use o mesmo orçamento e os mesmos casos críticos obrigatórios.

| Medida | Cálculo e interpretação |
| --- | --- |
| Cobertura | Casos selecionados divididos pelo total da suíte |
| Regressões detectadas | Casos com regressão encontrados na seleção divididos pelos casos com regressão na execução Full. Exibir “não aplicável” quando não houver regressões. |
| Regressões perdidas | Lista de casos com regressão que ficaram fora do plano, com campos e gravidade |
| Chamadas evitáveis | Duas vezes o número de casos excluídos, sob a configuração de uma geração por lado |
| Custo projetado | Somar o custo registrado dos pares selecionados no replay. Custo desconhecido continua desconhecido. Separar valores simulados de custos estimados a partir do uso real. |

**Teste de aceitação.** Em uma suíte de 10 casos com regressões em 3, um plano de 4 casos que encontre 2 delas deve mostrar cobertura de 40%, detecção de 2/3, o ID do caso perdido e 12 gerações evitáveis. O replay deve registrar zero chamadas novas. Em uma execução Selected isolada, o total de regressões perdidas é desconhecido.

O replay mede o efeito da seleção naquela amostra de saídas. Uma geração por lado não caracteriza a variabilidade do modelo. Repetições, testes estatísticos e generalizações para dados de produção ficam para uma versão posterior.

## 5. O que fica fora da v0.1

- Avaliação semântica de texto livre, segundo LLM como juiz, RAG, áudio e agentes com ferramentas.
- Treinamento de modelos para seleção, detecção automática de alterações no código e aprendizado entre clientes.
- Organizações, cobrança, chaves de API dos usuários, SDK e CLI distribuídos, integração com PRs de terceiros.
- Aplicativos nativos, integrações setoriais, BigQuery, exportação PDF e data lake.

O próprio repositório usará GitHub Actions para validar o motor e os exemplos. O produto só passará a bloquear PRs de outros projetos após ter um contrato de autenticação próprio para CI.
