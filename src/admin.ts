import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readConfig } from './config.js';
import { Store } from './store.js';

const usage = [
  'Comandos do Doggin (npm run admin -- ...)',
  '  plano <número com DDI> <basico|plus|pro> [dias]',
  '  consultar <número com DDI>',
  '  assinantes [plus|pro]',
  '  bloquear <número com DDI> [motivo]',
  '  desbloquear <número com DDI>',
  '  historico <número com DDI>',
  '  status | pausar | retomar',
].join('\n');

const planLabels = { basic: 'Básico', plus: 'Plus', pro: 'Pro' };
const outputLabels: Record<string, string> = {
  sticker: 'Figurinha', soundSticker: 'Figurinha com áudio', soundVideo: 'MP4 com áudio',
};

function accountId(value: string | undefined) {
  const cleaned = value?.trim().replace(/[\s()-]/g, '');
  const phone = cleaned?.match(/^\+?([1-9]\d{7,14})(?:@s\.whatsapp\.net)?$/)?.[1];
  if (phone) return phone + '@s.whatsapp.net';
  if (cleaned && /^\d+@lid$/.test(cleaned)) return cleaned;
  throw new Error('Informe o número com DDI ou o ID consultado com !plano id.');
}

async function main() {
  const [action, account, value, duration] = process.argv.slice(2);
  const accountActions = ['plano', 'consultar', 'bloquear', 'desbloquear', 'historico', 'liberar', 'revogar'];
  if (!action || action === '--help' || action === 'ajuda') {
    console.log(usage);
    return;
  }
  if (![...accountActions, 'assinantes', 'status', 'pausar', 'retomar'].includes(action)) throw new Error(usage);

  process.umask(0o077);
  const config = readConfig();
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  const store = new Store(join(config.dataDir, 'doggin.sqlite'));
  const format = new Intl.DateTimeFormat('pt-BR', {
    dateStyle: 'short', timeStyle: 'short', timeZone: config.dayFormat.resolvedOptions().timeZone,
  });
  try {
    if (action === 'pausar' || action === 'retomar') store.setPaused(action === 'pausar');
    if (['status', 'pausar', 'retomar'].includes(action)) {
      console.log(store.isPaused() ? 'Envios pausados.' : 'Envios habilitados.');
      return;
    }
    if (action === 'assinantes') {
      if (account && account !== 'plus' && account !== 'pro') throw new Error('Informe plus ou pro para filtrar.');
      const subscribers = store.subscribers();
      const plus = subscribers.filter(row => row.plan === 'plus').length;
      console.log(subscribers.length + ' acessos ativos · ' + plus + ' Plus · ' + (subscribers.length - plus) + ' Pro');
      console.table(subscribers.filter(row => !account || row.plan === account).map(row => ({
        Número: row.user.replace(/@s\.whatsapp\.net$/, ''),
        Plano: planLabels[row.plan],
        'Válido até': format.format(row.expiresMs),
      })));
      return;
    }

    const id = accountId(account);
    switch (action) {
      case 'plano':
      case 'liberar': {
        const plan = action === 'liberar' ? 'plus' : value?.toLowerCase();
        if (plan === 'basico' || plan === 'básico') {
          store.revokePlan(id);
          console.log('Plano Básico aplicado.');
          return;
        }
        if (plan !== 'plus' && plan !== 'pro') throw new Error('Informe basico, plus ou pro.');
        const expires = store.grantPlan(id, plan, Number(action === 'liberar' ? value : duration));
        console.log('Doggin ' + planLabels[plan] + ' ativo até ' + format.format(expires) + '.');
        return;
      }
      case 'revogar':
        store.revokePlus(id);
        console.log('Acesso Plus revogado.');
        return;
      case 'bloquear': {
        const reason = process.argv.slice(4).join(' ').trim() || 'Bloqueio manual';
        store.block(id, reason);
        console.log('Número bloqueado.');
        return;
      }
      case 'desbloquear':
        console.log(store.unblock(id) ? 'Bloqueio removido.' : 'Número livre para usar o Doggin.');
        return;
      case 'historico':
        console.table(store.history(id).map(row => ({
          Pedido: format.format(Number(row.requestedMs)),
          Envio: row.sentMs === null ? '—' : format.format(Number(row.sentMs)),
          Estado: row.state === 'sent' ? 'Enviado' : 'Confirmação pendente',
          Plano: row.plan ? planLabels[row.plan as keyof typeof planLabels] : '—',
          Mídia: row.media ?? '—',
          Formato: row.format ? outputLabels[String(row.format)] : '—',
          Cota: row.countedInQuota === 1 ? 'Sim' : 'Não',
        })));
        return;
      case 'consultar': {
        const now = Date.now();
        const plan = store.planFor(id, now);
        const block = store.blockFor(id);
        console.log('Doggin ' + planLabels[plan.name] + (plan.expiresMs ? ' ativo até ' + format.format(plan.expiresMs) : ''));
        if (plan.name === 'basic') {
          const remaining = Math.max(0, config.freeQuota - store.used(id, config.dayFormat.format(now)));
          console.log(remaining + ' de ' + config.freeQuota + ' figurinhas disponíveis hoje.');
        }
        if (block) console.log('Bloqueado em ' + format.format(block.blockedMs) + ' · ' + block.reason);
        return;
      }
    }
  } finally {
    store.close();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Falha na administração do Doggin.');
  process.exitCode = 1;
});
