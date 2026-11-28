# Doggin Bot

Doggin é um bot de WhatsApp que cria figurinhas de fotos, GIFs e vídeos. Ele responde a comandos na legenda da mídia ou em uma resposta citada.

## Testar depois de clonar

Com Docker e Docker Compose 2.24 ou superior, rode os comandos abaixo.

```sh
git clone https://github.com/vitorgcecato/doggin-bot.git
cd doggin-bot
docker compose up --build bot-test
```

Escaneie o QR do terminal em **WhatsApp → Aparelhos conectados**. Quando aparecer `Doggin conectado.`, abra a conversa com você mesmo e envie uma foto com `!fig` na legenda ou um vídeo com `!som`. Você também pode mandar a mídia primeiro e responder a ela com o comando. Use `!som video` para testar a versão em MP4.

O modo de teste aceita comandos somente na conversa consigo mesmo. A sessão fica no volume `doggin-test-data`. Para encerrar, use `Ctrl+C`. O vínculo fica salvo para o próximo teste.

O comando abaixo testa conversão, áudio, cotas e uma rajada simulada de comandos sem vincular um número.

```sh
docker compose run --rm --build tests
```

## Rodar sem Docker no Linux

Requer Node.js 24, FFmpeg e ffprobe. O FFmpeg precisa dos encoders WebP, Opus e H.264.

```sh
sudo apt install ffmpeg
npm ci
npm run build
DOGGIN_MODE=test DOGGIN_DATA_DIR=./data/test npm start
```

Escaneie o QR e use a conversa consigo mesmo. Nesse teste a sessão e o SQLite ficam em `data/test/`. Para rodar em produção sem Docker, copie `.env.example` para `.env`, configure o grupo e use `npm start`.

## Comandos

| Comando padrão | O que faz |
| --- | --- |
| `!fig`, `!sticker` ou `!crop` | Cria uma figurinha quadrada de foto, GIF ou vídeo, incluindo a faixa de áudio quando o vídeo tiver uma |
| `!som` | Envia figurinha sonora para vídeos de até 10 segundos e MP4 com áudio para vídeos mais longos |
| `!som video` | Envia um MP4 com áudio e enquadramento original |
| `!ajuda` | Mostra os comandos configurados |
| `!plano` | Consulta o plano e a cota disponível |
| `!plano id` | Mostra o ID da própria conta na conversa privada para administração do plano |
| `!grupo id` | Mostra o ID do grupo habilitado |
| `!grupo ativar` | Reativa o bot pela conta autorizada que o adicionou |
| `!grupo desativar` | Desativa o bot pela conta que liberou o grupo |
| `!presentear all 7 plus` | Dá sete dias de Plus aos participantes do grupo pelo número de administrador |

Altere os nomes e o prefixo no `.env`, depois reinicie o bot. O primeiro nome é usado nas respostas de ajuda. Os outros nomes funcionam como aliases.

```dotenv
DOGGIN_PREFIX=.
DOGGIN_STICKER_COMMAND=st,figurinha
DOGGIN_SOUND_COMMAND=audio,som
```

Com esse exemplo, `.st` e `.figurinha` criam figurinhas, e `.audio` e `.som` escolhem o formato de acordo com a duração do vídeo com áudio.

## Banco local e planos

O bot usa `data/doggin.sqlite` no volume `doggin-data` do Latitude. Esse banco guarda os planos, vínculos de identidade do WhatsApp, grupos, bloqueios e reservas de cota. A API consulta o banco separado de métricas com contagens de uso.

| Plano | Acesso |
| --- | --- |
| Básico | 3 figurinhas por pessoa por dia, nos grupos habilitados. A cota vira à meia-noite no fuso configurado, São Paulo por padrão. |
| Plus | Figurinhas ilimitadas nos grupos habilitados e na conversa privada. |
| Pro | Benefícios do Plus e acesso nos grupos em que o assinante adiciona o Doggin. |

Na seção **Grupos** do painel, escolha o grupo principal e informe o seu número de administrador. Fotos, GIFs e vídeos enviados ao grupo principal recebem uma resposta automática. Cada participante usa a própria cota. Os grupos definidos em `DOGGIN_FREE_GROUPS` também aceitam os comandos. O comando `!grupo id` mostra o ID em um grupo liberado.

O número de administrador cadastrado no painel pode usar `!presentear all 7 plus` dentro de um grupo para presentear os participantes atuais. Escolha de 1 a 3650 dias e `plus` ou `pro`. Quem já tem o plano recebe os dias a partir do vencimento. Num presente Plus, o resumo informa quantas contas já têm Pro. Um presente Pro dura o prazo indicado e o Plus anterior volta a valer se ainda estiver ativo quando o Pro vencer. O bot confirma a quantidade no grupo.

As figurinhas usam recorte central para preencher o quadrado de 512 por 512. No grupo principal, vídeos com áudio de até 10 segundos viram figurinhas com o som até o último quadro. Vídeos com áudio mais longos voltam em MP4 para preservar a definição e a taxa de quadros. Use `!fig` ou `!crop` para pedir uma figurinha sonora de um vídeo longo. A animação usa quadros completos para evitar resíduos visuais. O Doggin tenta preservar a cadência original e ajusta a compressão e a taxa de quadros para caber em 500 KB. Use `DOGGIN_SOUND_MAX_SECONDS` para configurar a duração máxima entre 1 e 120 segundos. Vídeos sem faixa de áudio e GIFs geram figurinhas animadas.

Os comandos de mídia, ajuda e consulta de plano funcionam nos grupos liberados e na conversa privada para Plus e Pro. Ao ser adicionado a outro grupo, o Doggin registra quem o adicionou e verifica se é o administrador ou se tem Pro ativo. A permissão é conferida antes do envio. Números bloqueados ficam sem resposta no privado e nos grupos.

A primeira abertura do SQLite aplica a migração. Os grupos ativados pelo Plus antigo mantêm o acesso até a validade registrada na migração. A identificação de quem adicionou o bot começa com os eventos de entrada. Grupos anteriores sem registro aparecem na lista para que o administrador possa escolher o principal.

## Administração no Latitude

Use `docker compose exec bot node dist/admin.js` seguido de um dos comandos abaixo. Para rodar fora do Docker, use `npm run admin --`. Use o número com DDI ou o identificador obtido com `!plano id`.

Se o bot tiver encerrado após uma restrição, use `docker compose run --rm --no-deps bot node dist/admin.js status` para consultar a pausa no mesmo volume. Depois de resolver a restrição no WhatsApp, substitua `status` por `retomar` e inicie o bot pelo Compose.

| Comando | Ação |
| --- | --- |
| `plano NUMERO plus 30` ou `plano NUMERO pro 30` | Libera acesso por 30 dias. Renovações do mesmo plano somam dias à validade vigente. Trocas começam com o prazo informado. |
| `plano NUMERO basico` | Volta ao Básico. |
| `consultar NUMERO` | Mostra plano, validade, saldo no Básico e bloqueio, quando houver. |
| `assinantes`, `assinantes plus`, `assinantes pro` | Mostra totais por plano e a lista local de acessos pagos ativos. |
| `bloquear NUMERO MOTIVO` e `desbloquear NUMERO` | Controla o acesso por número. O bloqueio também cancela os pedidos pendentes daquele usuário. |
| `historico NUMERO` | Mostra até 20 envios recentes, com data, plano, tipo da mídia e formato. Registros anteriores à migração têm os campos novos em branco. |
| `status`, `pausar`, `retomar` | Consulta ou altera a pausa persistente da fila de envio. |

Os comandos de plano concedem acesso local. A integração com o Mercado Pago será responsável pela cobrança e pela renovação automática. Os comandos antigos `npm run plus -- liberar`, `consultar` e `revogar` continuam disponíveis.

## Conversão e compatibilidade

PNG, JPEG, WebP estático, GIF e vídeos MP4, MOV e WebM podem ser enviados como mídia ou documento. O bot reserva a cota ao aceitar a conversão e devolve a vaga se o pedido expirar ou falhar antes do envio.

O modo `native` usa o formato de figurinha sonora sobre o Baileys. A reprodução depende da versão do WhatsApp do destinatário. O comando `!som video` envia um MP4 com o enquadramento original e áudio sincronizado, até a duração configurada para vídeos com áudio. Defina `DOGGIN_SOUND_MODE=video` para que `!som` sempre envie MP4.

## Servidor local com Docker Compose

Execute na pasta `doggin-bot`, com `doggin-api` ao lado. Com o Docker iniciado no Latitude, rode `python3 conectar-whatsapp.py` no Linux ou `py conectar-whatsapp.py` no Windows. O iniciador reaproveita o projeto do volume `doggin-data` quando encontra uma instalação, recompila os serviços e abre os logs do bot para você ver o QR. Se houver mais de um projeto, use `--projeto NOME` com o nome da sessão desejada.

No celular, abra **WhatsApp → Aparelhos conectados → Conectar um aparelho**. Escaneie o QR quando o terminal pedir. Aguarde `Doggin conectado.` e pressione Ctrl+C para voltar ao terminal. O bot e a API continuam em segundo plano.

Para executar as etapas pelo Docker diretamente, use o mesmo nome de projeto da instalação anterior.

```sh
test -f .env || cp .env.example .env
docker compose -f compose.yaml -f compose.server.yaml up -d --build bot api
docker compose -f compose.yaml -f compose.server.yaml ps
```

Mantenha `DOGGIN_DATA_DIR=./data` para usar o volume `doggin-data`. Caso o WhatsApp peça vínculo, o QR aparece nos logs de `docker compose logs -f bot`. Para validar a API no Latitude, consulte `http://127.0.0.1:8787/healthz`.

## Filas e capacidade

O bot aceita até três pedidos simultâneos da mesma pessoa por padrão e processa um de cada vez, na ordem da fila. A fila de envio serializa respostas de texto e figurinhas, com uma resposta de texto pendente por conversa e vagas reservadas para resultados de mídia.

| Ajuste no `.env` | Padrão | O que controla |
| --- | ---: | --- |
| `DOGGIN_WORKERS` | 1 | Conversões em andamento, até a entrega do resultado |
| `DOGGIN_QUEUE_SIZE` | 10 | Conversões aguardando uma vaga |
| `DOGGIN_CHAT_QUEUE_SIZE` | 4 | Conversões em andamento ou em espera por conversa |
| `DOGGIN_USER_QUEUE_SIZE` | 3 | Conversões em andamento ou em espera por pessoa |
| `DOGGIN_QUEUE_WAIT_SECONDS` | 45 | Prazo para iniciar cada etapa depois de entrar na fila |
| `DOGGIN_SEND_INTERVAL_MS` | 1500 | Intervalo mínimo entre tentativas de envio do número |
| `DOGGIN_CHAT_INTERVAL_MS` | 3000 | Intervalo mínimo entre tentativas na mesma conversa |
| `DOGGIN_TEXT_QUEUE_SIZE` | 6 | Respostas de texto pendentes ou em envio |

Quando a fila enche, pedidos excedentes são recusados e avisos usam a mesma fila de saída. Pedidos cancelados antes do envio devolvem a cota. A pausa cancela as figurinhas pendentes e permanece após reinícios. Se um envio já foi iniciado e o resultado ficou incerto, o bot mantém o pedido para evitar duplicação. O histórico operacional dura sete dias e guarda metadados, como tipo da mídia e resultado. O conteúdo da mídia é usado temporariamente na conversão.

O log `Filas do Doggin` registra a ocupação, a saturação, os descartes e as falhas a cada minuto, sem IDs de clientes. Se a fila de conversão lotar com CPU disponível e saída livre, aumente `DOGGIN_WORKERS` gradualmente. Se a saída estiver acumulando, aumentar os workers só aumenta a espera. Meça com a proporção real de fotos, GIFs e vídeos antes de abrir o acesso para muita gente.

Mantenha um processo de conexão e envio para a sessão. Quando um servidor virar o gargalo de conversão, a evolução é mover a conversão para workers separados com uma fila durável, como Redis com BullMQ. Use o ID da mensagem como chave de deduplicação, expire os trabalhos e arquivos temporários e preserve um único remetente com limite global por sessão. Retente apenas falhas transitórias de conversão e preparação com atraso progressivo. Se o envio já começou e a confirmação ficou incerta, preserve o estado para investigação.

O controle de ritmo reduz rajadas. Se o WhatsApp sinalizar restrição na conta ou retornar um limite 429 no envio, o Doggin pausa a saída para revisão. Confira a situação da conta antes de usar `retomar`. Falhas transitórias de conexão têm tentativas limitadas. Os intervalos acima são parâmetros internos do Doggin. O vínculo via Baileys usa um cliente não oficial e pode sofrer restrições do WhatsApp mesmo com esses controles. [Baileys](https://github.com/WhiskeySockets/Baileys) · [Política do WhatsApp Business](https://business.whatsapp.com/policy?lang=pt_BR)

A Evolution API pode concentrar a gestão de sessões e eventos. Com o conector `WHATSAPP-BAILEYS`, continua usando o WhatsApp Web pelo Baileys. O Doggin usa um formato específico para anexar áudio à figurinha. Antes de trocar o transporte, valide foto, animação, áudio nativo e grupos com números de teste. [Evolution API](https://github.com/evolution-foundation/evolution-api)

## Verificação

Rode `npm test` no Linux ou `docker compose run --rm --build tests`. A suíte testa conversão com FFmpeg, filas, cotas, grupos e o formato enviado para a figurinha com áudio. Teste a reprodução em Android, iPhone e WhatsApp Web com uma sessão vinculada.

## Referências

- Projeto de referência para comandos e conversão de figurinhas sonoras. [Figurinhas com Som](https://github.com/coelhobugado/whatsapp-figurinhas-com-som)
- Discussão de compatibilidade do formato de som. [Baileys #2932](https://github.com/WhiskeySockets/Baileys/issues/2932)
