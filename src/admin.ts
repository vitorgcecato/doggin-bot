import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { stateDirectory } from './config.js';
import { Store } from './store.js';

const [action, account, inputDays] = process.argv.slice(2);
const usage = 'Use npm run plus -- liberar <número com DDI> <dias>, consultar <número> ou revogar <número>.';
const phone = account?.match(/^\+?([1-9]\d{7,14})(?:@s\.whatsapp\.net)?$/)?.[1];
const id = phone ? phone + '@s.whatsapp.net' : /^\d+@lid$/.test(account ?? '') ? account : undefined;

async function main() {
  if (!id || !['liberar', 'consultar', 'revogar'].includes(action)) throw new Error(usage);
  const days = Number(inputDays);
  if (action === 'liberar' && (!Number.isInteger(days) || days < 1 || days > 3650)) {
    throw new Error('Informe a validade do Plus em dias, de 1 a 3650.');
  }
  process.umask(0o077);
  const data = stateDirectory();
  await mkdir(data, { recursive: true, mode: 0o700 });
  const store = new Store(join(data, 'doggin.sqlite'));
  try {
    if (action === 'revogar') {
      store.revokePlus(id);
      console.log('Acesso Plus revogado.');
      return;
    }
    const expires = action === 'liberar' ? store.grantPlus(id, days) : store.plusUntil(id);
    console.log(expires > Date.now() ? 'Plus ativo até ' + new Date(expires).toISOString() : 'Conta no plano Free.');
  } finally {
    store.close();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Falha ao consultar o plano.');
  process.exitCode = 1;
});
