import { createCipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { getMediaKeys, proto } from '@whiskeysockets/baileys';

const stickerField = 26;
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

      const sticker = proto.Message.StickerMessage.encode(value.stickerMessage)
        .uint32(fieldWithBytes(stickerField))
        .bytes(proto.Message.AudioMessage.encode(audio).finish())
        .finish();
      const embedded = encode({}).uint32(fieldWithBytes(stickerField)).bytes(sticker).finish();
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

export async function audioSidecar(audio: Buffer, mediaKey: Uint8Array, uploadedHash: Uint8Array): Promise<Buffer> {
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, 'audio');
  if (!iv || !cipherKey || !macKey) throw new Error('Chaves da mídia de áudio incompletas.');
  const encrypt = createCipheriv('aes-256-cbc', cipherKey, iv);
  const ciphertext = Buffer.concat([encrypt.update(audio), encrypt.final()]);
  const tag = createHmac('sha256', macKey).update(iv).update(ciphertext).digest().subarray(0, 10);
  const hash = createHash('sha256').update(ciphertext).update(tag).digest();
  if (hash.length !== uploadedHash.length || !timingSafeEqual(hash, uploadedHash)) {
    throw new Error('O áudio preparado não corresponde à mídia enviada.');
  }
  const parts: Buffer[] = [];
  let previous: Uint8Array = iv;
  for (let offset = 0; offset < ciphertext.length; offset += 64 * 1024) {
    const block = ciphertext.subarray(offset, offset + 64 * 1024);
    parts.push(createHmac('sha256', macKey).update(previous).update(block).digest().subarray(0, 10));
    previous = block.subarray(-16);
  }
  return Buffer.concat(parts);
}
