# Doggin Bot

Doggin é um bot de WhatsApp que cria figurinhas de fotos, GIFs e vídeos. Ele responde a comandos na legenda da mídia ou em uma resposta citada.

## Rodar no Linux

Requer Node.js 24, FFmpeg e ffprobe. O FFmpeg precisa dos encoders WebP, Opus e H.264.

```sh
sudo apt install ffmpeg
npm ci
cp .env.example .env
npm run build
npm start
```

Escaneie o QR do terminal em **WhatsApp → Aparelhos conectados**. A sessão e o banco SQLite ficam em `data/`. Mantenha essa pasta privada e persistente entre reinícios.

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

PNG, JPEG, WebP estático, GIF e vídeos MP4, MOV e WebM podem ser enviados como mídia ou documento. A fila padrão processa um pedido por vez. O bot reserva a cota durante a conversão e libera a vaga quando a conversão ou a preparação falha antes do envio.

O modo `native` usa o formato de figurinha sonora sobre o Baileys. A reprodução depende da versão do WhatsApp do destinatário. Para enviar som em MP4 por padrão, defina `DOGGIN_SOUND_MODE=video`, ou use `!som video` em um pedido específico.

## VPS com Docker Compose

```sh
cp .env.example .env
docker compose up -d --build
docker compose logs -f bot
```

Mantenha `DOGGIN_DATA_DIR=./data` para usar o volume `doggin-data`. O QR aparece nos logs. Depois de editar o `.env`, rode `docker compose up -d` para aplicar a configuração. No contêiner, a liberação manual usa `docker compose exec bot node dist/admin.js liberar 5511000000000 30`.

## Verificação

Rode `npm test` para compilar e testar comandos, fila, cotas, grupos, conversões e a estrutura da figurinha com áudio. A reprodução em Android, iPhone e WhatsApp Web é conferida após vincular um número de teste.

## Referências

- Projeto de referência para comandos e conversão de figurinhas sonoras. [Figurinhas com Som](https://github.com/coelhobugado/whatsapp-figurinhas-com-som)
- Discussão de compatibilidade do formato de som. [Baileys #2932](https://github.com/WhiskeySockets/Baileys/issues/2932)
