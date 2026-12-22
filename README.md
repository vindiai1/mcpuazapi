# mcpuazapi — WhatsApp (uazapi) como conector do Claude

Servidor MCP remoto (Streamable HTTP) com login OAuth 2.1, para usar como
**conector personalizado** no Claude. Permite ler e listar grupos, membros e
mensagens do WhatsApp e responder neles, via [uazapiGO](https://uazapi.com).

## Várias instâncias (números)

Com `UAZAPI_ADMIN_TOKEN`, o servidor atende várias instâncias da uazapi. Toda ferramenta
aceita o parâmetro `instance` (nome completo ou parcial, ex.: `vindi`). `list_groups` e
`list_chats` sem `instance` buscam em todas e indicam em qual instância está cada resultado.
O admin token é usado apenas para `GET /instance/all` e nunca sai do servidor.
O dono (master) vê **todas** as instâncias do servidor nas ferramentas de mensagem; uma instância nova aparece sozinha
assim que existe na uazapi, sem mexer em variável. Convidados veem só as deles. O vigia de quedas cobre todas.

\* Defina `UAZAPI_ADMIN_TOKEN` ou `UAZAPI_TOKEN`.

## Ferramentas

| Ferramenta | O que faz |
|---|---|
| `whatsapp_status` | Lista as instâncias e se cada uma está conectada |
| `list_groups` | Lista/busca grupos (paginado) |
| `get_group` | Detalhes de um grupo (descrição, configurações, nº de membros) |
| `list_group_members` | Membros do grupo com nome, telefone e papel (admin/membro) |
| `list_chats` | Conversas recentes (grupos/contatos, filtro de não lidas) |
| `read_messages` | Lê mensagens de um grupo ou conversa (paginado), com áudios transcritos, imagens e PDFs lidos |
| `fetch_history` | Pede ao celular mensagens mais antigas que as guardadas (`/message/history-sync`), opcionalmente lendo os PDFs |
| `get_media_link` | Link para baixar a mídia de uma mensagem |
| `get_media_file` | Arquivo original da mídia (PDF, imagem, áudio, documento) em base64, baixado pelo servidor, com nome, tipo, tamanho e SHA-256; arquivo grande vem em partes (`offset` / `nextOffset` até `done`) |
| `send_message` | Envia texto para grupo/contato, podendo citar uma mensagem e mencionar pessoas |
| `react_to_message` | Reage com emoji |
| `mark_as_read` | Marca mensagens como lidas |
| `edit_message` | Edita uma mensagem enviada por este número (só com o ok do usuário) |
| `delete_message` | Apaga para todos uma mensagem enviada por este número (só com o ok do usuário) |
| `send_media` | Envia imagem, vídeo, áudio, áudio de voz, documento ou figurinha a partir de um link |
| `send_location` / `send_contact` | Envia localização ou cartão de contato |
| `update_chat` | Marca a conversa como lida, fixa, arquiva ou silencia (não envia nada) |
| `send_menu` | Botões de resposta rápida, lista de opções ou enquete |
| `pin_message` | Fixa ou desafixa uma mensagem na conversa ou no grupo (1, 7 ou 30 dias) |
| `create_group` | Cria um grupo com nome e participantes (só com o ok do usuário); não repete se já houver um com o mesmo nome |
| `update_group_members` | Adiciona, remove, promove, tira de admin, aprova ou recusa pedidos no grupo |
| `save_contact` | Salva um número na agenda do WhatsApp (não envia nada) |
| `message_status` | Quem recebeu e quem leu uma mensagem enviada |
| `chat_details` | Detalhes de um contato ou grupo (nome salvo, etiquetas, não lidas) |
| `check_numbers` | Verifica se números têm WhatsApp |
| `list_labels` | Etiquetas do WhatsApp Business |
| `get_style` / `learn_style` / `save_style` | Jeito de escrever de Denis em cada número, usado nas sugestões |
| `wait_for_reply` | Numa conversa ao vivo, espera a pessoa responder e devolve o que ela mandou assim que ela para de escrever (pausa de 20 s por padrão) |

`send_message` também aceita `typing_seconds` para mostrar "digitando..." antes de enviar. `send_media` aceita `file_url` ou `file_base64` (com `mime_type`), para mandar um arquivo gerado na hora sem link público.

As chamadas à uazapi passam por uma fila por número, com no mínimo `UAZAPI_MIN_GAP_MS` (padrão 150 ms) entre elas. Leituras são repetidas até 3 vezes em erro 429 ou 5xx (respeitando `Retry-After`); envios nunca são repetidos, porque um envio com timeout pode já ter saído.

Com `ALLOW_SEND=false` as três últimas ficam desativadas (somente leitura).

## Monitoramento com aprovação

Com `MONITOR_RULES` e `WEBHOOK_SECRET`, o servidor cadastra um webhook (adicional — não apaga
os existentes) nas instâncias monitoradas e acompanha as mensagens novas:

1. Mensagem nova numa conversa dentro do escopo → espera `DEBOUNCE_SECONDS` (padrão 150 s) sem
   mensagem nova naquela conversa.
2. A IA (DeepSeek 4.1 via OpenRouter, chave em `OPENROUTER_API_KEY`) lê as últimas 40 mensagens e
   decide se vale responder; se sim, escreve uma resposta sugerida. Sem `AI_MODEL`, o servidor
   consulta a lista de modelos do OpenRouter e escolhe o DeepSeek 4.1 (ou o DeepSeek mais novo);
   o id escolhido aparece no log e em `monitor_status`. Para fixar outro, defina `AI_MODEL`.
   Áudios são transcritos (OpenRouter, Whisper turbo) e ligações entram como "[ligação ...]". Em
   grupos, a IA também lê a conversa privada e as ligações (últimas 72 h) de Denis com quem está
   esperando resposta: se o assunto já foi resolvido no privado ou por telefone, não sugere nada.
3. A sugestão fica **pendente**. **Nada é enviado sem aprovação.** No Claude, peça "quais respostas
   estão pendentes?" — `list_pending_replies` mostra a conversa e a sugestão; responda "ok"
   (`approve_reply`), "não" (`discard_reply`) ou dite um texto editado (`approve_reply` com `text`).
4. Se você mesma responder na conversa pelo celular, a sugestão pendente é descartada.

| Ferramenta | O que faz |
|---|---|
| `monitor_status` | Escopo monitorado, contadores e erros |
| `list_pending_replies` | Sugestões aguardando aprovação (com as últimas mensagens) |
| `approve_reply` | Envia a sugestão (ou o texto editado). Repetir a chamada é seguro: não manda duas vezes |
| `discard_reply` | Descarta sem enviar |

Escopo (`MONITOR_RULES`): `nome=*` todas as conversas; `nome=groups` todos os grupos;
`nome=group:texto` grupos com "texto" no nome; `nome=contact:texto` conversas individuais com
contato cujo nome salvo ou nome de perfil contém "texto" — essas sugestões saem marcadas como
**IMPORTANTE** e aparecem primeiro. Uma instância pode ter várias regras (basta uma bater);
maiúsculas e acentos são ignorados. Ex.:
`denis paraguay=*;denis vindi=group:vindi;denis vindi=contact:bilal;denis paraguay=contact:bilal`.

As sugestões ficam em `DATA_DIR/suggestions.json` (na Railway, um volume em `/data`).

## Gestão de instâncias (admin)

Com `UAZAPI_ADMIN_TOKEN`, o MCP gerencia todas as instâncias do servidor uazapi (inclusive as que não estão em `UAZAPI_INSTANCES`):

| Ferramenta | O que faz |
|---|---|
| `list_instances` | Todas as instâncias, com status, número, perfil e última desconexão; também o estado do vigia de quedas |
| `connect_instance` | Conecta/reconecta: devolve `connectUrl` (página com QR Code que se renova sozinho e opção de código de pareamento), `qrImageUrl` (QR em PNG) e a imagem do QR. Com `phone`, devolve o código de pareamento |
| `create_instance` | Cria uma instância nova e devolve o link do QR Code |
| `disconnect_instance` | Logout (a instância continua existindo). Só com confirmação do usuário |
| `delete_instance` | Remove para sempre. Exige `confirm_name` com o nome exato e confirmação do usuário |

O link `/connect/<token>` é assinado, vale só para aquela instância e expira (padrão 60 min; 24 h nos alertas). Os tokens nunca saem do servidor.

**Vigia de quedas:** a cada `INSTANCE_WATCH_SECONDS` (60) o servidor lê `/instance/all`. Se uma instância que estava conectada fica desconectada por mais de `INSTANCE_WATCH_GRACE_SECONDS` (120), abre um alerta em `list_alerts` (`instancia_desconectada`) com o link do QR Code; quando ela reconecta, o alerta fecha sozinho. Opcional: `INSTANCE_ALERT_NOTIFY="denis vindi|5562999999999"` manda o aviso com o link por WhatsApp (pela instância indicada, para o número indicado). `INSTANCE_WATCH=off` desliga.

## Ligações e "dar um toque"

- `make_call`: liga para um contato. Sem áudio é só um **toque** (o telefone toca, sem voz) e, por padrão,
  desliga assim que a pessoa atende; se ninguém atender, cai sozinha em `ring_seconds` (padrão 30).
  Com `audio_url` ou `audio_message_id` (um áudio do WhatsApp), o áudio toca quando a pessoa atende e a
  ligação cai no fim do áudio. Cada ligação precisa do ok explícito do usuário.
- `call_status` / `list_calls`: tocando, atendida (com duração), recusada, perdida, indisponível etc.
  Vêm dos eventos `call` da uazapi (`Call` e `CallLog`), num webhook próprio por instância
  (`/webhook/uazapi/<WEBHOOK_SECRET>/call`, só `events: ["call"]`, cadastrado ao subir sem mexer nos outros).
  Histórico em `DATA_DIR/calls.json`. Os eventos não trazem áudio: não dá para ouvir nem gravar a conversa.
- `reject_call`: recusa uma ligação recebida.
- `nudge` ("dar um toque"), roda sozinho no servidor: liga, desliga quando atendem e responde citando a
  mensagem pendente com um lembrete; se não atender, espera, liga de novo (padrão 3 vezes, 2 min entre elas)
  e, depois do último toque sem atender, espera mais 5 min (`final_wait_minutes`) antes da mensagem final citando a mesma mensagem. Para se a pessoa responder. `list_nudges`
  acompanha e `cancel_nudge` para. Estado em `DATA_DIR/nudges.json` (retoma depois de reiniciar).

## Convidados (multiusuário)

O dono do servidor pode dar acesso a outras pessoas, cada uma com o WhatsApp dela. Ninguém compartilha senha.

1. O dono pede ao Claude `create_invite` com o nome da pessoa. Sai um link de uso único (vale 7 dias, até 30).
2. A pessoa abre o link, escolhe usuário e senha (guardada só como hash scrypt em `DATA_DIR/users.json`).
   Com `create_whatsapp` ligado (padrão), a página já cria um número para ela na uazapi (`convidado-<usuário>`) e abre a página do QR Code.
3. No Claude dela: Configurações > Conectores > Adicionar conector personalizado, com o endereço `/mcp` deste servidor.
   Na tela de login ela preenche **usuário** e senha. O dono continua entrando só com a senha (`LOGIN_PASSWORD`), com o usuário em branco.
4. Se o número cair, ela mesma pede `connect_my_whatsapp` e recebe o QR Code de novo.

O que cada um vê:
- O convidado só vê as instâncias atribuídas a ele, em todas as ferramentas (conversas, grupos, envio, ligações, toques, estilos, alertas,
  respostas pendentes e base de conhecimento, que também é separada por pessoa). Gestão do servidor (`list_instances`, `create_instance`,
  `delete_instance`...), saldo do OpenRouter e convites ficam só com o dono.
- O dono é master: vê e age em todas as instâncias, inclusive as dos convidados, e em todas as entradas de conhecimento. Em `list_instances` as dos convidados aparecem com o campo `guest`.

Ferramentas do dono: `create_invite`, `list_users`, `revoke_user` (corta o acesso na hora), `reactivate_user`, `cancel_invite`,
`reset_user_password` (link de senha nova), `assign_instance` / `unassign_instance` (dar ou tirar um número já existente).
Ferramentas do convidado: `my_account`, `connect_my_whatsapp`.

Observações: transcrição de áudio, leitura de imagem e estilo dos convidados usam a mesma `OPENROUTER_API_KEY` do servidor.
Sugestões automáticas (monitoramento) só valem para os números listados em `MONITOR_RULES`.
Trocar `AUTH_SECRET` ou `LOGIN_PASSWORD` derruba as sessões de todos, convidados inclusive (as contas continuam).

## Segurança

- **Nenhum segredo fica no código.** Tudo vem de variáveis de ambiente (veja `.env.example`).
- Login OAuth com senha (`LOGIN_PASSWORD`), PKCE S256 obrigatório, limite de 10 tentativas erradas por IP a cada 15 min.
- Tokens assinados com HMAC (`AUTH_SECRET`), sem banco de dados. Access token de 1h, refresh de 90 dias.
- **Trocar `LOGIN_PASSWORD` ou `AUTH_SECRET` derruba todas as sessões conectadas.**
- Só aceita redirect para `claude.ai`, `claude.com` e `localhost` (ajustável em `ALLOWED_REDIRECT_HOSTS`).
- O token da uazapi nunca é enviado ao Claude: fica só no servidor.
- O webhook só aceita chamadas na URL secreta (`WEBHOOK_SECRET`) **e** com o token de uma instância liberada no corpo.

## Variáveis de ambiente

| Variável | Obrigatória | Descrição |
|---|---|---|
| `UAZAPI_URL` | sim | URL da sua instância, ex.: `https://SEU-SUBDOMINIO.uazapi.com` |
| `UAZAPI_ADMIN_TOKEN` | sim* | Admin token do servidor: o MCP lista as instâncias e usa o token de cada uma |
| `UAZAPI_INSTANCES` | não | Números principais, separados por vírgula (vazio = todos): onde o webhook de ligações é cadastrado ao subir e o estilo é aprendido sozinho. O master vê todas as instâncias de qualquer jeito |
| `UAZAPI_TOKEN` | sim* | Alternativa: token de uma única instância |
| `LOGIN_PASSWORD` | sim | Senha da tela de login (mín. 8 caracteres) |
| `AUTH_SECRET` | sim | Segredo aleatório, mín. 32 caracteres |
| `PUBLIC_URL` | não | URL pública; na Railway usa `RAILWAY_PUBLIC_DOMAIN` automaticamente |
| `ALLOW_SEND` | não | `false` para somente leitura |
| `MAX_UPLOAD_MB` | não | Tamanho máximo do arquivo mandado pelo link de upload do `send_media` (padrão 100) |
| `TIMEZONE` | não | Fuso dos horários exibidos (padrão `America/Sao_Paulo`) |
| `OPENROUTER_MANAGEMENT_KEY` | não | Management key do OpenRouter com permissão **Billing: Read Only**, só para `openrouter_credits` ler o saldo da conta |

## Deploy na Railway

1. Crie um serviço a partir deste repositório.
2. Configure as variáveis acima em **Variables** do serviço.
3. Gere um domínio público (Settings → Networking → Generate Domain).
4. Teste: `https://SEU-DOMINIO/health` deve responder `{"ok":true}`.

## Conectar no Claude

1. Claude → **Configurações → Conectores → Adicionar conector personalizado**.
2. URL: `https://SEU-DOMINIO/mcp`
3. Clique em **Conectar**, digite a senha (`LOGIN_PASSWORD`) e autorize.

## Rodar localmente

```bash
npm install
cp .env.example .env   # preencha os valores
node --env-file=.env src/server.js
npm test               # teste ponta a ponta com uazapi simulada
```

## Transcrição de áudios

Com `OPENROUTER_API_KEY`, `read_messages` devolve o texto dos áudios em `transcription`, e o
monitoramento usa a transcrição ao sugerir respostas. O servidor escolhe na lista de modelos do
OpenRouter o Whisper "turbo" (ou defina `TRANSCRIBE_MODEL`); se o OpenRouter não oferecer
Whisper, a transcrição fica desativada e o log lista as alternativas. As transcrições ficam em
cache em `DATA_DIR/transcriptions.json` (cada áudio é transcrito uma vez só). `TRANSCRIBE_AUDIO=false`
desliga a transcrição.

### Áudios de fora do WhatsApp (`transcribe_audio`)

Para transcrever um arquivo de áudio qualquer (ex.: um `.m4a` mandado como anexo no chat do
Claude), use `transcribe_audio`. Chamada sem argumentos, ela devolve um link de upload assinado
(30 min) e o comando `curl`; o `POST` do arquivo nesse link já devolve a transcrição em JSON:

```
curl -sS --data-binary @"Nova Gravação 61.m4a" "<uploadUrl>?name=audio.m4a"
```

Também aceita `url` (link https do arquivo) ou `audio_base64` (só para áudios pequenos). Limite de
20 MB por arquivo; mesmo Whisper e mesmo cache (por conteúdo) dos áudios do WhatsApp.

## Enviar arquivos do computador (`send_media` com link de upload)

Para mandar um vídeo, PDF ou planilha que está no computador ou na sessão, sem link público,
chame `send_media` **sem** `file_url` e **sem** `file_base64`, já com `chat_id`, `instance`, `type`
(`document` manda sem perder qualidade), `file_name` e `caption`. A resposta traz um link de upload
assinado (30 min, uso único) com o destino gravado dentro dele, e o comando `curl`:

```
curl -sS -F file=@"Apresentação.mp4" "<uploadUrl>"
```

O envio acontece na hora e a resposta do `curl` confirma (`sent`, `id`). O servidor guarda o arquivo
só em memória, entrega para a uazapi por um link interno curto (`/outbox/…`, 10 min, poucas leituras)
e apaga depois do envio; se a uazapi não conseguir baixar, tenta de novo em base64. Quem tem o link
não consegue trocar o destino, e não existe rota que liste arquivos. Limite: `MAX_UPLOAD_MB` (100).

## Saldo do OpenRouter (`openrouter_credits`)

Mostra o saldo da conta OpenRouter em dólares: `total_credits`, `total_usage` e `remaining`, mais
`low: true` quando o saldo está em `alert_below` ou menos (padrão US$ 15). O endpoint `/credits` do
OpenRouter só aceita uma **management key**: crie uma em openrouter.ai/settings/management-keys
(Access level: Custom, Billing: Read Only, o resto None) e salve na Railway como
`OPENROUTER_MANAGEMENT_KEY`. A chave nunca é devolvida nem logada; o saldo aparece no log ao subir.

## Imagens

Com `OPENROUTER_API_KEY`, imagens (comprovantes, notas, prints de erro) são lidas por um modelo de
visão do OpenRouter: `read_messages` devolve o conteúdo em `imageContent` e as sugestões usam esse
conteúdo. O modelo é o Gemini Flash mais novo com visão da lista do OpenRouter (escolhido automaticamente;
o id aparece no log e em `monitor_status`) ou o fixado em `VISION_MODEL`. Cache em `DATA_DIR/images.json`. `READ_IMAGES=false` desliga.

## Alertas de pagamento

Quando uma conversa monitorada traz dados para receber pagamento **novos ou diferentes** (chave
PIX, conta/agência, carteira de cripto, IBAN, alias) ou frases como "mudamos a conta", o servidor
cria um alerta na hora (texto) ou ao ler áudio/imagem, e a IA também pode marcar. `list_alerts`
mostra os alertas (com "diferente do anterior" quando já havia outro dado na conversa);
`dismiss_alert` encerra. A sugestão de resposta nunca repete os dados: se a IA tentar, ela é
trocada por um pedido de confirmação por ligação. Alertas em `DATA_DIR/alerts.json`.

## Menos ruído

Listas automáticas de estoque/preço ("CONFERÊNCIA GERAL DE ESTOQUE", "LISTA DISPONÍVEL", tabelas
com muitas linhas de preço) não geram sugestão e aparecem omitidas no contexto da IA. Frases extras:
`NOISE_PATTERNS` (separadas por `|`).

## Jeito de escrever por número

Um minuto depois de subir, o servidor lê as mensagens que Denis digitou em cada número (não as enviadas pela API), mascara números, links e e-mails, e pede à IA um perfil só da forma de escrever: tamanho, saudação, gírias, emojis, idioma e formatação. O perfil fica em `DATA_DIR/styles.json`, é refeito a cada 14 dias e entra no prompt das respostas sugeridas daquele número. `save_style` grava um perfil manual, que não é sobrescrito. Desligue com `STYLE_AUTO_LEARN=false`.

## Base de conhecimento

`save_knowledge` / `list_knowledge` / `get_knowledge` / `delete_knowledge` guardam informações de
cada cliente/sistema (ex.: GoldPrime, Vindi System) em `DATA_DIR/knowledge.json`. Cada entrada tem
`match` (partes do nome do grupo/conversa, ids, ou `*`) e entra no contexto da IA nas conversas
correspondentes. Não guarde senhas nem chaves ali.

Entradas também podem vir de variáveis de ambiente privadas `KNOWLEDGE_<NOME>` (JSON com `title`,
`match`, `instance` opcional e `content`), carregadas a cada inicialização — útil para resumos de
sistemas que não devem ir para o repositório público.

## Repasse obrigatório entre grupos

Cada tipo de mensagem tem seus grupos: `RELAY_RULES="instância|tipo|gatilhos|grupos obrigatórios|grupos errados|minutos"`
(várias separadas por `;`; a primeira regra cujo gatilho bate decide o tipo). Gatilhos são palavras
(sem acento) e/ou `@imagem` / `@documento`; grupos são termos contidos no nome do grupo.

- Quando Denis manda uma mensagem de um tipo num grupo obrigatório, o servidor confere depois de N
  minutos se ela também está nos outros obrigatórios (mesmo valor, mesma mídia perto do horário, ou
  mesmo tipo). Se faltar, cria o alerta "repasse esquecido" em `list_alerts`.
- Se uma mensagem identificada por palavra cair num grupo errado, alerta "grupo errado" na hora.
- `RELAY_SENDERS` (opcional): outros remetentes que contam como "você" (ex.: `crown mobile`).
- Nada é enviado automaticamente. O mapa tipo → grupos aparece no log na inicialização.

Exemplo (Crown Mobile: comprovante nos 2 de pagamento, transferência só em movimentação, pedido nos 3):

```
denis paraguay|comprovante|comprovante,pix,deposito,@imagem|pagamento|movimenta|15;
denis paraguay|transferencia|transfer|movimenta|pagamento|15;
denis paraguay|pedido|pedido,invoice,@documento|movimenta,pagamento||15
```

O formato antigo de 4 campos (`instância|grupos|gatilhos|minutos`, tudo em todos) continua aceito.

## Esperar a resposta (`wait_for_reply`)

Para conversas ao vivo: depois de enviar, o Claude chama `wait_for_reply` na mesma conversa. A ferramenta
fica esperando a outra pessoa responder (o webhook de mensagens acorda a espera na hora; sem webhook, ela
consulta a uazapi a cada `WAIT_POLL_MS`, padrão 2500 ms). Depois da primeira mensagem, espera `quiet_seconds`
(padrão 20 s) sem nada novo, para pegar as mensagens que vêm em seguida, e devolve tudo já lido (áudio
transcrito, imagem descrita, PDF lido) com o `latestId` para responder citando. Conta como lido para a
checagem antes de enviar. Nada é enviado.

- Ponto de partida: `since` (id ou data/hora); senão a última mensagem lida da conversa; senão o último envio.
- Tempo máximo por chamada: `timeout_seconds` (padrão 120, limitado a `WAIT_MAX_SECONDS`, padrão 280).
  Sem resposta, volta `replied: false`; chame de novo para continuar.
- Se Denis responder pelo celular no meio, a espera para e devolve `youReplied`.
- `keep_watching_minutes` (padrão 30): sem resposta até o timeout, o servidor continua de olho na conversa
  (mesmo fora de `MONITOR_RULES`, nas instâncias monitoradas) e, quando a pessoa responder, deixa a sugestão
  pendente depois de `quiet_seconds`, sem esperar o `DEBOUNCE_SECONDS`.
- `monitor_status` mostra as esperas (`waitForReply`) e as conversas sob vigia (`watching`).

## Envio garantido (send_message e approve_reply)

Depois que um texto aprovado chega ao servidor, a entrega é responsabilidade dele (`src/outbox.js`, gravado em `DATA_DIR/outbox.json`):

- **Falha passageira** (rede, 429, 5xx, número desconectado): tenta de novo sozinho por cerca de 15 minutos. A chamada espera até 25 s e, se ainda não saiu, volta com `retrying: true`.
- **Sem duplicar:** se uma tentativa pode ter saído, confere a conversa antes de repetir. O mesmo texto pedido de novo para a mesma conversa em até 10 min devolve `alreadySent: true` (para repetir de propósito: `repeat: true`).
- **Sem falha calada:** o que não saiu fica em `notSent` (`list_pending_replies`), em `monitor_status.outbox` e vira alerta (`envio_falhou`) em `list_alerts`, com o motivo. Também avisa quando a uazapi aceita e o WhatsApp recusa depois.
- **Conversa mudou:** se a pessoa escreveu ou o dono respondeu pelo celular entre as tentativas, a mensagem não sai e o alerta explica (em grupo, só a resposta do dono conta).
- **Reinício:** envios abertos são retomados ao subir.

Uma chamada interrompida no aplicativo (outra mensagem do usuário no meio) pode nem chegar aqui. Nesse caso basta chamar de novo com os mesmos argumentos. O log tem uma linha por chamada (`[tool] nome: ok|ERRO em N ms`), sem conteúdo.

## A skill deste MCP (`vindi__skill`)

`vindi__skill` entrega a skill do Claude para usar este MCP, com versão, data e changelog. O Claude compara com a skill salva
na conta e propõe a atualização. O texto tem preferências pessoais, então **não fica neste repositório**: vem das variáveis
`SKILL_MD` (o SKILL.md inteiro) e `SKILL_CHANGELOG` no Railway. Sem elas, a ferramenta não aparece.

Aqui fica só `skill.lock.json` (versão e hashes). `test/skill.test.js` falha quando uma ferramenta ou os argumentos dela mudam
sem versão nova da skill. Para atualizar: mude o SKILL.md, ponha a versão nova no CHANGELOG.md e no `metadata.version`, rode
`npm run skill:lock -- PASTA`, troque as duas variáveis e faça o deploy. No log de subida, `[skill]` mostra a versão carregada
e avisa se ela não for a do lock.
