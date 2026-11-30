import { resolve } from 'node:path';

const defaultCommands = {
  sticker: 'fig,sticker',
  sound: 'som',
  help: 'ajuda',
  plan: 'plano',
  group: 'grupo',
  gift: 'presentear',
};

const commandVariables = {
  sticker: 'DOGGIN_STICKER_COMMAND',
  sound: 'DOGGIN_SOUND_COMMAND',
  help: 'DOGGIN_HELP_COMMAND',
  plan: 'DOGGIN_PLAN_COMMAND',
  group: 'DOGGIN_GROUP_COMMAND',
  gift: 'DOGGIN_GIFT_COMMAND',
};

export type Command = keyof typeof defaultCommands;
export type SoundMode = 'native' | 'video';

function entries(value: string): string[] {
  return value.split(',').map(part => part.trim()).filter(Boolean);
}

function numberSetting(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const value = env[name]?.trim();
  if (!value) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(number) || number < min || number > max) {
    throw new Error(name + ' deve ser um inteiro de ' + min + ' a ' + max + '.');
  }
  return number;
}

export function stateDirectory(env = process.env): string {
  return resolve(env.DOGGIN_DATA_DIR?.trim() || 'data');
}

export function readConfig(env = process.env) {
  const mode = env.DOGGIN_MODE?.trim() || 'production';
  if (mode !== 'test' && mode !== 'production') throw new Error('DOGGIN_MODE deve ser test ou production.');
  const prefix = env.DOGGIN_PREFIX?.trim() || '!';
  if (!/^\S{1,4}$/u.test(prefix)) throw new Error('DOGGIN_PREFIX deve ter de 1 a 4 caracteres sem espaço.');

  const commands = new Map<string, Command>();
  const labels = {} as Record<Command, string>;
  for (const key of Object.keys(defaultCommands) as Command[]) {
    const variable = commandVariables[key];
    const names = entries(env[variable] ?? defaultCommands[key]).map(name => name.toLocaleLowerCase('pt-BR'));
    if (names.length === 0 || names.some(name => !/^[\p{L}\p{N}_-]{1,24}$/u.test(name))) {
      throw new Error(variable + ' deve ter nomes separados por vírgula.');
    }
    if (key === 'gift' && env[variable] === undefined && commands.has(names[0])) {
      labels[key] = '';
      continue;
    }
    for (const name of names) {
      if (commands.has(name)) throw new Error('O comando ' + prefix + name + ' tem mais de uma definição.');
      commands.set(name, key);
    }
    labels[key] = prefix + names[0];
  }
  if (!commands.has('crop')) commands.set('crop', 'sticker');

  const soundMode = env.DOGGIN_SOUND_MODE?.trim() || 'native';
  if (soundMode !== 'native' && soundMode !== 'video') throw new Error('DOGGIN_SOUND_MODE deve ser native ou video.');

  const timeZone = env.DOGGIN_TIME_ZONE?.trim() || 'America/Sao_Paulo';
  const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const freeGroups = new Set(entries(env.DOGGIN_FREE_GROUPS ?? ''));
  if ([...freeGroups].some(group => !/^[\d-]+@g\.us$/.test(group))) {
    throw new Error('DOGGIN_FREE_GROUPS deve conter IDs de grupo terminados em @g.us.');
  }
  const siteUrl = new URL(env.DOGGIN_SITE_URL?.trim() || 'https://doggin.vercel.app/#planos');
  if (siteUrl.protocol !== 'https:' || siteUrl.username || siteUrl.password) {
    throw new Error('DOGGIN_SITE_URL deve ser um endereço HTTPS.');
  }

  return {
    mode,
    prefix,
    commands,
    labels,
    soundMode,
    dayFormat,
    freeGroups,
    siteUrl: siteUrl.href,
    dataDir: stateDirectory(env),
    metricsDb: env.DOGGIN_METRICS_DB?.trim(),
    controlSocket: env.DOGGIN_CONTROL_SOCKET?.trim(),
    whadisDestination: env.DOGGIN_WHADIS_DESTINATION?.trim(),
    freeQuota: numberSetting(env, 'DOGGIN_FREE_QUOTA', 3, 1, 100),
    maxInputBytes: numberSetting(env, 'DOGGIN_MAX_INPUT_MB', 16, 1, 32) * 1024 ** 2,
    maxSeconds: numberSetting(env, 'DOGGIN_MAX_SECONDS', 8, 1, 10),
    soundMaxSeconds: numberSetting(env, 'DOGGIN_SOUND_MAX_SECONDS', 120, 1, 120),
    workers: numberSetting(env, 'DOGGIN_WORKERS', 1, 1, 4),
    queueSize: numberSetting(env, 'DOGGIN_QUEUE_SIZE', 10, 1, 50),
    chatQueueSize: numberSetting(env, 'DOGGIN_CHAT_QUEUE_SIZE', 4, 1, 50),
    userQueueSize: numberSetting(env, 'DOGGIN_USER_QUEUE_SIZE', 3, 1, 50),
    queueWaitMs: numberSetting(env, 'DOGGIN_QUEUE_WAIT_SECONDS', 45, 1, 120) * 1000,
    sendIntervalMs: numberSetting(env, 'DOGGIN_SEND_INTERVAL_MS', 1500, 100, 30_000),
    chatIntervalMs: numberSetting(env, 'DOGGIN_CHAT_INTERVAL_MS', 3000, 100, 60_000),
    textQueueSize: numberSetting(env, 'DOGGIN_TEXT_QUEUE_SIZE', 6, 1, 20),
    ffmpeg: env.FFMPEG_PATH?.trim() || 'ffmpeg',
    ffprobe: env.FFPROBE_PATH?.trim() || 'ffprobe',
  } satisfies { soundMode: SoundMode } & Record<string, unknown>;
}

export type Config = ReturnType<typeof readConfig>;

export function parseCommand(value: string, config: Pick<Config, 'prefix' | 'commands'>) {
  const text = value.trim();
  if (!text.startsWith(config.prefix)) return;
  const [name, ...words] = text.slice(config.prefix.length).trim().toLocaleLowerCase('pt-BR').split(/\s+/u);
  const command = config.commands.get(name);
  if (command) return { command, args: words };
}
