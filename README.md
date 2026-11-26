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
| `!fig` ou `!sticker` | Cria uma figurinha de foto, GIF ou vídeo |
| `!som` | Usa o som do vídeo na figurinha animada |
| `!som video` | Envia um MP4 quadrado com áudio |
| `!ajuda` | Mostra os comandos configurados |
| `!plano` | Consulta o plano e a cota disponível |
| `!plano id` | Mostra o ID da própria conta na conversa privada para ativar o Plus |
| `!grupo id` | Mostra o ID do grupo atual |
| `!grupo ativar` | Ativa o bot naquele grupo pela conta Plus |
| `!grupo desativar` | Permite à conta que ativou o bot desativá-lo naquele grupo |

Altere os nomes e o prefixo no `.env`, depois reinicie o bot. O primeiro nome é usado nas respostas de ajuda. Os outros nomes funcionam como aliases.

```dotenv
DOGGIN_PREFIX=.
DOGGIN_STICKER_COMMAND=st,figurinha
DOGGIN_SOUND_COMMAND=audio,som
```

Com esse exemplo, `.st` e `.figurinha` criam figurinhas comuns, e `.audio` e `.som` criam figurinhas sonoras.

## Free e Plus

O Free permite **3 figurinhas por pessoa por dia**, no fuso de São Paulo por padrão. Adicione o Doggin ao grupo da comunidade, rode `!grupo id` e coloque o ID em `DOGGIN_FREE_GROUPS`. Separe os IDs por vírgula para habilitar mais de um grupo.

O Plus libera figurinhas ilimitadas, criação no privado e ativação em grupos aos quais o Doggin já foi adicionado. Nos grupos ativados por assinantes, cada participante usa a cota do próprio plano. O grupo perde a ativação ao expirar o Plus da conta que o habilitou.

A ativação do Plus é feita pelo operador, com o terminal no mesmo servidor do bot. Substitua o número de exemplo pelo número com DDI ou pelo ID obtido com `!plano id`.

```sh
npm run plus -- liberar 5511000000000 30
npm run plus -- consultar 5511000000000
npm run plus -- revogar 5511000000000
```

Uma nova liberação soma os dias à validade vigente. O comando modifica o acesso local. A cobrança automática fica para uma integração futura.

## Conversão e compatibilidade

PNG, JPEG, WebP estático, GIF e vídeos MP4, MOV e WebM podem ser enviados como mídia ou documento. O bot reserva a cota ao aceitar a conversão e devolve a vaga se o pedido expirar ou falhar antes do envio.

O modo `native` usa o formato de figurinha sonora sobre o Baileys. A reprodução depende da versão do WhatsApp do destinatário. Para enviar som em MP4 por padrão, defina `DOGGIN_SOUND_MODE=video`, ou use `!som video` em um pedido específico.

## VPS com Docker Compose

```sh
cp .env.example .env
docker compose up -d --build
docker compose logs -f bot
```

Mantenha `DOGGIN_DATA_DIR=./data` para usar o volume `doggin-data`. O QR aparece no terminal de logs. Depois de editar o `.env`, rode `docker compose up -d` para aplicar a configuração. No contêiner, a liberação manual usa `docker compose exec bot node dist/admin.js liberar 5511000000000 30`.

## Filas e capacidade

O bot responde a comandos recebidos. A fila de conversão limita os pedidos em memória e mantém um pedido em andamento por pessoa. A fila de envio serializa respostas de texto e figurinhas, com uma resposta de texto pendente por conversa e vagas reservadas para resultados de mídia.

| Ajuste no `.env` | Padrão | O que controla |
| --- | ---: | --- |
| `DOGGIN_WORKERS` | 1 | Conversões em andamento, até a entrega do resultado |
| `DOGGIN_QUEUE_SIZE` | 10 | Conversões aguardando uma vaga |
| `DOGGIN_QUEUE_WAIT_SECONDS` | 45 | Prazo para iniciar cada etapa depois de entrar na fila |
| `DOGGIN_SEND_INTERVAL_MS` | 1500 | Intervalo mínimo entre tentativas de envio do número |
| `DOGGIN_CHAT_INTERVAL_MS` | 3000 | Intervalo mínimo entre tentativas na mesma conversa |
| `DOGGIN_TEXT_QUEUE_SIZE` | 6 | Respostas de texto pendentes ou em envio |

Quando a fila enche, pedidos excedentes são descartados e avisos usam a mesma fila de saída. Desconexões cancelam o trabalho pendente. O SQLite preserva os IDs dos pedidos que já iniciaram o envio por sete dias para impedir reenvios ao receber o mesmo comando. A fila guarda os metadados em memória e baixa a mídia assim que um worker está disponível. Ao reiniciar, o bot libera cotas dos pedidos que ficaram pendentes.

O log `Filas do Doggin` registra a ocupação, a saturação, os descartes e as falhas a cada minuto, sem IDs de clientes. Se a fila de conversão lotar com CPU disponível e saída livre, aumente `DOGGIN_WORKERS` gradualmente. Se a saída estiver acumulando, aumentar os workers só aumenta a espera. Meça com a proporção real de fotos, GIFs e vídeos antes de abrir o acesso para muita gente.

Mantenha um processo de conexão e envio para a sessão. Quando um servidor virar o gargalo de conversão, a evolução é mover a conversão para workers separados com uma fila durável, como Redis com BullMQ. Use o ID da mensagem como chave de deduplicação, expire os trabalhos e arquivos temporários e preserve um único remetente com limite global por sessão. Retente apenas falhas transitórias de conversão e preparação com atraso progressivo. Se o envio já começou e a confirmação ficou incerta, preserve o estado para investigação.

O controle de ritmo reduz rajadas. Bloqueios e restrições do WhatsApp fazem o bot parar, e falhas transitórias de conexão têm tentativas limitadas. Os intervalos acima são parâmetros internos do Doggin. O vínculo via Baileys usa um cliente não oficial e pode ser restringido pelo WhatsApp mesmo com esses controles. Para operação comercial, avalie a API oficial da Meta e valide a compatibilidade das figurinhas sonoras e dos grupos antes de migrar. [Baileys](https://github.com/WhiskeySockets/Baileys) · [Política do WhatsApp Business](https://business.whatsapp.com/policy?lang=pt_BR)

A Evolution API pode concentrar a gestão de sessões e eventos. Com o conector `WHATSAPP-BAILEYS`, continua usando o WhatsApp Web pelo Baileys. O Doggin usa um formato específico para anexar áudio à figurinha. Antes de trocar o transporte, valide foto, animação, áudio nativo e grupos com números de teste. [Evolution API](https://github.com/evolution-foundation/evolution-api)

## Verificação

Rode `npm test` no Linux ou `docker compose run --rm --build tests`. A suíte testa conversão com FFmpeg, filas, cotas, grupos e o formato enviado para a figurinha com áudio. Teste a reprodução em Android, iPhone e WhatsApp Web com uma sessão vinculada.

## Referências

- Projeto de referência para comandos e conversão de figurinhas sonoras. [Figurinhas com Som](https://github.com/coelhobugado/whatsapp-figurinhas-com-som)
- Discussão de compatibilidade do formato de som. [Baileys #2932](https://github.com/WhiskeySockets/Baileys/issues/2932)
