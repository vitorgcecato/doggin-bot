import { proto } from '@whiskeysockets/baileys';

const stickerMessageField = 26;
const stickerAudioField = 26;
const stickerMarkerField = 24;
const soundMessageField = 134;
const fieldWithBytes = (field: number) => (field << 3) | 2;

// The package's protobuf schema predates sound stickers. Only messages created
// by the sound sender carry this symbol. Regular messages use the original encoder.
const audioAttachment = Symbol('doggin audio');
type SoundMessage = proto.IMessage & { [audioAttachment]?: proto.Message.IAudioMessage };
let enabled = false;

export function attachAudio(message: proto.IMessage, audio: proto.Message.IAudioMessage) {
  if (!enabled) {
    const encode = proto.Message.encode;
    proto.Message.encode = (value: SoundMessage, writer) => {
      const audio = value[audioAttachment];
      if (!audio || !value.stickerMessage) return encode(value, writer);

      // O formato enviado pelos clientes inclui explicitamente o campo 24 com valor zero.
      const sticker = proto.Message.StickerMessage.encode(value.stickerMessage)
        .uint32(stickerMarkerField << 3).uint32(0)
        .uint32(fieldWithBytes(stickerAudioField))
        .bytes(proto.Message.AudioMessage.encode(audio).finish())
        .finish();
      const embedded = encode({}).uint32(fieldWithBytes(stickerMessageField)).bytes(sticker).finish();
      const envelope = proto.Message.FutureProofMessage.encode({}).uint32(fieldWithBytes(1)).bytes(embedded).finish();

      // Keep the plain sticker on the object for routing, and put only the
      // sound sticker and any ordinary message context on the wire.
      const { stickerMessage: _sticker, ...context } = value;
      return encode(context, writer).uint32(fieldWithBytes(soundMessageField)).bytes(envelope);
    };
    enabled = true;
  }
  (message as SoundMessage)[audioAttachment] = audio;
}
