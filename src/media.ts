import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Config, SoundMode } from './config.js';

const exec = promisify(execFile);
const size = 512;
const audioSampleRate = 48_000;
const shortSoundSeconds = 10;
const maxAnimationBytes = 500_000;
const minFrameMs = 8;
const maxAnimationFps = 1000 / minFrameMs;
const maxVideoBytes = 16_000_000;
const formats = 'png_pipe,apng,jpeg_pipe,webp_pipe,gif,mov,matroska,webm';
const safeInput = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', formats, '-max_alloc', '268435456'];
const videoScale = 'min(1,1280/max(ih,ih*dar))';
const videoFit = `scale=w='max(2,trunc(ih*dar*${videoScale}/2)*2)':h='max(2,trunc(ih*${videoScale}/2)*2)':flags=lanczos,setsar=1`;
const squareCrop = "crop=w='max(1,min(iw,ih/sar))':h='max(1,min(ih,iw*sar))':exact=1";
const animationProfiles = [[15, 78], [12, 64], [10, 50], [8, 36], [6, 22], [5, 12]] as const;
// FPS, qualidade WebP, resolução antes de ampliar e esforço de compressão opcional.
const longSoundProfiles = [[8, 16, 160], [6, 18, 160], [4, 14, 144], [2, 10, 128]] as const;
const extendedSoundProfiles = [[3, 16, 144], [2, 10, 112], [1, 10, 96], [0.5, 8, 80]] as const;
const compactAnimation = [10, 128, 2] as const;
// Estimativa de compressão pelo número de quadros antes de testar o arquivo inteiro.
const sourceProfiles = [
  [80, 78, 512, 4], [160, 45, 320, 3], [320, 18, 192, 3], [Infinity, ...compactAnimation],
] as const;

export class MediaError extends Error {}

export type Result =
  | { kind: 'sticker'; webp: Buffer; animated: boolean }
  | { kind: 'soundSticker'; webp: Buffer; opus: Buffer; durationMs: number }
  | { kind: 'soundVideo'; video: Buffer };

type Tools = Pick<Config, 'ffmpeg' | 'ffprobe' | 'maxInputBytes' | 'maxSeconds' | 'soundMaxSeconds'>;
type Conversion = { mode: 'sticker' | SoundMode; preferAudio?: boolean; preferQuality?: boolean; signal?: AbortSignal };
type AnimationProfile = readonly [fps: number, quality: number, detail?: number, effort?: number];
type Animation = { webp: Buffer; timing: ReturnType<typeof webpTiming>; fps: number };
type Stream = {
  codec_type: string; codec_name?: string; width?: number; height?: number; duration?: string;
  pix_fmt?: string; avg_frame_rate?: string; r_frame_rate?: string;
  color_space?: string; color_primaries?: string; color_transfer?: string; disposition?: { attached_pic?: number };
};
type Probe = {
  format?: { format_name?: string; duration?: string };
  streams?: Stream[];
};

function stickerCrop(detail = size) {
  const resize = detail === size ? `scale=${size}:${size}:flags=lanczos`
    : `scale=${detail}:${detail}:flags=area,scale=${size}:${size}:flags=bilinear`;
  return `${squareCrop},${resize},format=rgba,setsar=1`;
}

function durationInSeconds(value?: string) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

function framesPerSecond(value?: string) {
  const [numerator, denominator = '1'] = value?.split('/') ?? [];
  const rate = Number(numerator) / Number(denominator);
  return Number.isFinite(rate) && rate > 0 ? rate : undefined;
}

function colorMetadataRepair(picture?: Stream) {
  if (picture?.color_space !== 'reserved') return;
  const codec = picture.codec_name;
  if (codec !== 'h264' && codec !== 'hevc') return;
  // Valor 2 significa cor não especificada. A matriz reservada impede a abertura do grafo no FFmpeg.
  const fields = ['matrix_coefficients=2'];
  if (picture.color_primaries === 'reserved') fields.push('colour_primaries=2');
  if (picture.color_transfer === 'reserved') fields.push('transfer_characteristics=2');
  return `${codec}_metadata=${fields.join(':')}`;
}

export async function checkMediaTools(config: Tools) {
  const options = { timeout: 8_000, maxBuffer: 256 * 1024 };
  const [{ stdout }] = await Promise.all([
    exec(config.ffmpeg, ['-hide_banner', '-encoders'], options),
    exec(config.ffprobe, ['-version'], options),
  ]);
  for (const codec of ['libwebp', 'libopus', 'libx264', 'aac']) {
    if (!new RegExp('\\b' + codec + '\\b').test(stdout)) throw new Error('O FFmpeg precisa do encoder ' + codec + '.');
  }
}

async function probe(input: string, config: Tools, signal: AbortSignal) {
  let info: Probe;
  try {
    const { stdout } = await exec(config.ffprobe, [
      '-v', 'error', ...safeInput, '-show_streams', '-show_format', '-of', 'json', input,
    ], { signal, timeout: 8_000, maxBuffer: 256 * 1024 });
    info = JSON.parse(stdout) as Probe;
  } catch {
    signal.throwIfAborted();
    throw new MediaError('Não consegui abrir a mídia. Envie uma foto, GIF ou vídeo MP4.');
  }
  const picture = info.streams?.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  const audioStream = info.streams?.find(stream => stream.codec_type === 'audio');
  const pixels = (picture?.width ?? 0) * (picture?.height ?? 0);
  if (pixels < 1 || pixels > 4096 * 4096) {
    throw new MediaError('Envie uma imagem ou vídeo com até 16 megapixels por quadro.');
  }
  const staticImage = ['png_pipe', 'jpeg_pipe', 'webp_pipe'].includes(info.format?.format_name ?? '');
  const videoSeconds = durationInSeconds(picture?.duration);
  const audioSeconds = durationInSeconds(audioStream?.duration);
  const averageFps = framesPerSecond(picture?.avg_frame_rate);
  const canCopyVideo = picture?.codec_name === 'h264' && picture.pix_fmt === 'yuv420p' && audioStream?.codec_name === 'aac'
    && videoSeconds !== undefined && audioSeconds !== undefined && Math.abs(videoSeconds - audioSeconds) <= 0.05;
  return {
    staticImage,
    audio: Boolean(audioStream),
    canCopyVideo,
    videoSeconds,
    estimatedSeconds: videoSeconds ?? durationInSeconds(info.format?.duration),
    videoFps: averageFps ?? framesPerSecond(picture?.r_frame_rate),
    // Sem taxa média, a taxa nominal pode representar a base de tempo de um APNG.
    preserveTiming: averageFps === undefined || averageFps <= maxAnimationFps,
    colorRepair: colorMetadataRepair(picture),
  };
}

function* webpChunks(file: Buffer) {
  if (file.toString('ascii', 0, 4) !== 'RIFF' || file.toString('ascii', 8, 12) !== 'WEBP') return;
  for (let position = 12; position + 8 <= file.length;) {
    const tag = file.toString('ascii', position, position + 4);
    const length = file.readUInt32LE(position + 4);
    const data = position + 8;
    if (data + length > file.length) throw new Error('WebP de saída incompleto.');
    yield { tag, data, length };
    position = data + length + (length % 2);
  }
}

function webpTiming(file: Buffer) {
  let durationMs = 0;
  let shortestFrameMs = Infinity;
  let lastFrameDurationAt: number | undefined;
  for (const { tag, data, length } of webpChunks(file)) {
    if (tag === 'ANMF' && length >= 16) {
      lastFrameDurationAt = data + 12;
      const frameMs = file.readUIntLE(lastFrameDurationAt, 3);
      durationMs += frameMs;
      shortestFrameMs = Math.min(shortestFrameMs, frameMs);
    }
  }
  return { durationMs, shortestFrameMs, lastFrameDurationAt };
}

function setIndependentFrames(file: Buffer) {
  let canvasFlags: number | undefined;
  for (const { tag, data, length } of webpChunks(file)) {
    if (tag === 'VP8X' && length >= 10) canvasFlags = data;
    if (tag !== 'ANMF' || length < 24) continue;
    // O quadro inteiro substitui o anterior, inclusive nos pixels transparentes.
    file[data + 15] |= 0x02;
    if (canvasFlags !== undefined && file.toString('ascii', data + 16, data + 20) === 'ALPH') {
      file[canvasFlags] |= 0x10;
    }
  }
}

export function webpDuration(file: Buffer): number {
  return webpTiming(file).durationMs;
}

function alignAnimationEnd(file: Buffer, { durationMs, lastFrameDurationAt }: ReturnType<typeof webpTiming>, endMs: number, fps: number) {
  const adjustment = endMs - durationMs;
  if (lastFrameDurationAt === undefined || !adjustment || Math.abs(adjustment) > Math.ceil(1000 / fps)) return durationMs;
  // Corrige o arredondamento do último quadro para manter a duração do vídeo.
  const lastFrameMs = file.readUIntLE(lastFrameDurationAt, 3) + adjustment;
  if (lastFrameMs < minFrameMs || lastFrameMs > 0xffffff) return durationMs;
  file.writeUIntLE(lastFrameMs, lastFrameDurationAt, 3);
  return endMs;
}

export async function convertMedia(input: Buffer, request: Conversion, config: Tools): Promise<Result> {
  if (!input.length) throw new MediaError('A mídia está vazia.');
  if (input.length > config.maxInputBytes) throw new MediaError('O arquivo excede o limite de tamanho do Doggin.');
  const clock = AbortSignal.timeout(55_000);
  const signal = request.signal ? AbortSignal.any([request.signal, clock]) : clock;
  const temp = await mkdtemp(join(tmpdir(), 'doggin-'));
  try {
    let source = join(temp, 'input');
    await writeFile(source, input, { mode: 0o600, signal });
    const { staticImage, audio, canCopyVideo, videoSeconds, estimatedSeconds, videoFps, preserveTiming, colorRepair } =
      await probe(source, config, signal);
    const requestedMode = request.mode === 'sticker' && request.preferAudio && !staticImage && audio ? 'native' : request.mode;
    const useVideo = requestedMode === 'native' && request.preferQuality
      && (estimatedSeconds ?? config.soundMaxSeconds) > shortSoundSeconds;
    const mode = useVideo ? 'video' : requestedMode;
    const seconds = mode === 'sticker' ? config.maxSeconds : config.soundMaxSeconds;
    const run = async (args: string[], runSignal = signal) => {
      try {
        await exec(config.ffmpeg, [
          '-v', 'error', '-nostdin', '-y', '-filter_threads', '1', ...safeInput, '-threads', '2',
          '-i', source, '-map_metadata', '-1', '-map_chapters', '-1', ...args,
        ], { signal: runSignal, maxBuffer: 256 * 1024 });
      } catch {
        runSignal.throwIfAborted();
        throw new MediaError('O Doggin não conseguiu converter essa mídia.');
      }
    };

    if (mode !== 'sticker' && (staticImage || !audio)) {
      throw new MediaError('Esse arquivo não tem uma faixa de áudio. Envie um vídeo com som.');
    }
    if (colorRepair) {
      const repaired = join(temp, 'colors.mkv');
      await run(['-map', '0:V:0', '-map', '0:a:0?', '-c', 'copy', '-bsf:v', colorRepair, repaired]);
      source = repaired;
    }
    if (mode === 'video') {
      const path = join(temp, 'reaction.mp4');
      const clipSeconds = Math.min(seconds, estimatedSeconds ?? seconds);
      const streams = ['-map', '0:V:0', '-map', '0:a:0', '-sn', '-dn'];
      if (canCopyVideo && videoSeconds !== undefined && videoSeconds <= seconds && input.length <= maxVideoBytes) {
        await run([...streams, '-c', 'copy', '-movflags', '+faststart', path]);
        const video = await readFile(path, { signal });
        if (video.length <= maxVideoBytes) return { kind: 'soundVideo', video };
      }
      const audioRate = 128;
      const bitrate = Math.min(8000, Math.floor((maxVideoBytes - 1_000_000) * 8 / (1000 * clipSeconds)) - audioRate);
      await run([
        ...streams, '-t', String(clipSeconds), '-shortest', '-vf', videoFit, '-fps_mode', 'vfr',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-threads', '2', '-preset', 'veryfast', '-crf', '20',
        '-maxrate', bitrate + 'k', '-bufsize', bitrate + 'k',
        '-af', 'apad', '-c:a', 'aac', '-b:a', audioRate + 'k', '-movflags', '+faststart', path,
      ]);
      const video = await readFile(path, { signal });
      if (video.length > maxVideoBytes) throw new MediaError('O MP4 ficou grande demais. Tente um trecho mais curto.');
      return { kind: 'soundVideo', video };
    }

    const path = join(temp, 'sticker.webp');
    if (staticImage) {
      for (const quality of [85, 65, 45, 25, 10]) {
        await run([
          '-map', '0:V:0', '-an', '-sn', '-dn', '-vf', stickerCrop(), '-frames:v', '1',
          '-c:v', 'libwebp', '-compression_level', '4', '-quality', String(quality), path,
        ]);
        const webp = await readFile(path, { signal });
        if (webp.length <= 100_000) return { kind: 'sticker', webp, animated: false };
      }
      throw new MediaError('A foto ficou grande demais para uma figurinha. Tente uma imagem mais simples.');
    }

    const clipSeconds = Math.min(seconds, estimatedSeconds ?? seconds);
    const soundSeconds = mode === 'native' ? clipSeconds : 0;
    const longSound = soundSeconds > shortSoundSeconds;
    const profiles = soundSeconds > 30 ? extendedSoundProfiles : longSound ? longSoundProfiles : animationProfiles;
    const loopCount = mode === 'native' ? '1' : '0';
    const sourceFps = Math.min(videoFps ?? Infinity, maxAnimationFps);
    const tryAnimation = async ([targetFps, quality, detail, effort = longSound ? 2 : 4]: AnimationProfile,
      originalTiming = false, runSignal = signal): Promise<{ bytes: number; animation?: Animation }> => {
      const fps = Math.min(targetFps, sourceFps);
      const frames = 'fps=' + fps + (mode === 'native' ? ':start_time=0' : '');
      const filters = originalTiming ? stickerCrop(detail) : frames + ',' + stickerCrop(detail);
      const timingOptions = originalTiming ? ['-fps_mode', 'passthrough', '-enc_time_base', '1:1000'] : [];
      // Codifica o quadro inteiro para evitar resíduos da composição com quadros anteriores.
      await run([
        '-map', '0:V:0', '-an', '-sn', '-dn', '-t', String(seconds),
        '-vf', filters, ...timingOptions,
        '-c:v', 'libwebp', '-compression_level', String(effort), '-quality', String(quality), '-loop', loopCount,
        '-fs', String(2 * maxAnimationBytes), path,
      ], runSignal);
      const webp = await readFile(path, { signal: runSignal });
      const timing = webpTiming(webp);
      if (webp.length > maxAnimationBytes) {
        // Uma tentativa interrompida pelo teto de tamanho ainda informa o custo por segundo.
        const scale = timing.durationMs > 0 ? Math.max(1, clipSeconds * 1000 / timing.durationMs) : 1;
        return { bytes: webp.length * scale };
      }
      if (mode === 'native' && timing.durationMs === 0) {
        throw new MediaError('Envie um vídeo um pouco mais longo para criar a figurinha com som.');
      }
      if (timing.shortestFrameMs < minFrameMs || (timing.durationMs === 0 && webp.length > 100_000)) {
        return { bytes: webp.length };
      }
      return { bytes: webp.length, animation: { webp, timing, fps } };
    };

    let animation: Animation | undefined;
    if (videoFps !== undefined) {
      // Reserva tempo do processamento para a conversão de reserva em vídeos mais pesados.
      const sourceDeadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      const [, quality, detail, effort] = sourceProfiles.find(([maximum]) => maximum >= sourceFps * clipSeconds)!;
      try {
        let attempt = await tryAnimation([sourceFps, quality, detail, effort], preserveTiming, sourceDeadline);
        if (!attempt.animation && attempt.bytes <= maxAnimationBytes && preserveTiming) {
          attempt = await tryAnimation([sourceFps, quality, detail, effort], false, sourceDeadline);
        }
        if (!attempt.animation && attempt.bytes > maxAnimationBytes && quality > compactAnimation[0]) {
          attempt = await tryAnimation([sourceFps, ...compactAnimation], preserveTiming, sourceDeadline);
        }
        let testedFps = sourceFps;
        for (let retry = 0; retry < 2 && !attempt.animation && attempt.bytes > maxAnimationBytes; retry++) {
          const projectedFps = testedFps * maxAnimationBytes / attempt.bytes;
          const estimatedFps = Math.floor(10 * Math.min(testedFps - 0.1, projectedFps)) / 10;
          if (estimatedFps < 2) break;
          attempt = await tryAnimation([estimatedFps, ...compactAnimation], false, sourceDeadline);
          testedFps = estimatedFps;
        }
        animation = attempt.animation;
      } catch (error) {
        signal.throwIfAborted();
        if (!sourceDeadline.aborted && !(error instanceof MediaError)) throw error;
      }
    }
    if (!animation) {
      for (const profile of profiles) {
        ({ animation } = await tryAnimation(profile));
        if (animation) break;
      }
    }
    if (!animation) throw new MediaError('A animação ficou grande demais. Tente um trecho de vídeo mais curto.');
    const { webp, timing, fps } = animation;
    if (timing.durationMs > 0) setIndependentFrames(webp);
    if (mode === 'sticker') return { kind: 'sticker', webp, animated: timing.durationMs > 0 };

    const endMs = Math.round(Math.min(seconds, videoSeconds ?? timing.durationMs / 1000) * 1000);
    const durationMs = alignAnimationEnd(webp, timing, endMs, fps);
    const audioPath = join(temp, 'sound.ogg');
    const samples = durationMs * (audioSampleRate / 1000);
    const audioFilter = `aresample=${audioSampleRate}:async=1:first_pts=0,apad,atrim=end_sample=${samples}`;
    await run([
      '-map', '0:a:0', '-vn', '-sn', '-dn', '-af', audioFilter,
      '-c:a', 'libopus', '-b:a', '32k', '-ar', String(audioSampleRate), '-ac', '1', audioPath,
    ]);
    return { kind: 'soundSticker', webp, opus: await readFile(audioPath, { signal }), durationMs };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export const stickerSize = size;
