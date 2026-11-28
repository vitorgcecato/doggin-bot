import { isJidGroup } from '@whiskeysockets/baileys';
import type { BaileysEventMap, GroupMetadata, GroupParticipant, WASocket } from '@whiskeysockets/baileys';
import { accountIds, knownAccountIds } from './messages.js';
import type { Store } from './store.js';

type ParticipantsUpdate = BaileysEventMap['group-participants.update'];
type DirectoryStatus = 'offline' | 'loading' | 'ready' | 'unavailable';

function includesBot(socket: WASocket, participants: GroupParticipant[]) {
  const me = knownAccountIds(socket.user?.id, socket.user?.lid, socket.user?.phoneNumber);
  return participants.some(participant => {
    const ids = knownAccountIds(participant.id, participant.lid, participant.phoneNumber);
    return (!!me.phone && ids.phone === me.phone) || (!!me.lid && ids.lid === me.lid);
  });
}

export async function groupAccounts(socket: WASocket, chat: string) {
  const metadata = await socket.groupMetadata(chat);
  if (metadata.id !== chat) throw new Error('A lista recebida pertence a outro grupo.');
  const bot = knownAccountIds(socket.user?.id, socket.user?.lid, socket.user?.phoneNumber);
  const members = metadata.participants.map(({ id, lid, phoneNumber }) => knownAccountIds(id, lid, phoneNumber));
  const lids = [bot, ...members].flatMap(({ lid, phone }) => lid && !phone ? [lid] : []);
  const mappings = lids.length ? await socket.signalRepository.lidMapping.getPNsForLIDs(lids) : null;
  const phones = new Map(mappings?.map(({ lid, pn }) => [lid, pn]));
  const resolve = (account: ReturnType<typeof knownAccountIds>) => account.lid && !account.phone
    ? knownAccountIds(account.lid, phones.get(account.lid)) : account;
  return { bot: resolve(bot), members: members.map(resolve) };
}

export class Groups {
  #socket?: WASocket;
  #names = new Map<string, string>();
  #status: DirectoryStatus = 'offline';
  #membershipRevision = 0;

  constructor(private readonly store: Store) {}

  connect(socket: WASocket) {
    this.#socket = socket;
    this.refresh();
  }

  disconnect(socket: WASocket) {
    if (this.#socket !== socket) return;
    this.#socket = undefined;
    this.#names.clear();
    this.#status = 'offline';
  }

  refresh() {
    const socket = this.#socket;
    if (!socket || this.#status === 'loading') return;
    this.#status = 'loading';
    void this.#load(socket, this.#membershipRevision);
  }

  async #load(socket: WASocket, membershipRevision: number) {
    try {
      const groups = await socket.groupFetchAllParticipating();
      if (this.#socket !== socket) return;
      if (membershipRevision !== this.#membershipRevision) {
        this.#status = 'ready';
        this.refresh();
        return;
      }
      this.#names = new Map(Object.values(groups).filter(group => !group.isCommunity && isJidGroup(group.id))
        .map(group => [group.id, group.subject || group.id]));
      this.#status = 'ready';
    } catch {
      if (this.#socket === socket) this.#status = 'unavailable';
    }
  }

  has(group: string) {
    return this.#names.has(group);
  }

  list(freeGroups: ReadonlySet<string>) {
    const now = Date.now();
    const groups = [...this.#names.entries()].map(([id, name]) => ({
      id, name, addedBy: this.store.groupAdder(id, now),
      active: this.store.groupIsActive(id, now, { free: freeGroups.has(id) }),
    }));
    groups.sort((left, right) => left.name.localeCompare(right.name, 'pt-BR'));
    return { ...this.store.groupSettings(), status: this.#status, groups };
  }

  async onParticipants(socket: WASocket, update: ParticipantsUpdate, signal: AbortSignal) {
    if (signal.aborted || !isJidGroup(update.id) || (update.action !== 'add' && update.action !== 'remove') ||
      !includesBot(socket, update.participants)) return;
    this.#membershipRevision += 1;
    if (update.action === 'remove') {
      this.store.noteGroupRemoval(update.id);
      this.#names.delete(update.id);
      return;
    }
    this.refresh();
    await this.#recordAddition(socket, update.id, update.author, update.authorPn, signal);
  }

  async onCreated(socket: WASocket, group: GroupMetadata, signal: AbortSignal) {
    if (signal.aborted || !isJidGroup(group.id) || !includesBot(socket, group.participants)) return;
    this.#membershipRevision += 1;
    if (!group.isCommunity && this.#socket === socket) this.#names.set(group.id, group.subject || group.id);
    const author = knownAccountIds(group.author, group.authorPn);
    await this.#recordAddition(socket, group.id,
      author.user ? group.author : group.owner, author.user ? group.authorPn : group.ownerPn, signal);
  }

  async #recordAddition(socket: WASocket, group: string, actor: string | undefined, alt: string | undefined, signal: AbortSignal) {
    const { user, lid, phone } = knownAccountIds(actor, alt);
    if (lid && phone) this.store.rememberIdentity(lid, phone);
    this.store.noteGroupAddition(group, user);
    if (lid && !phone) {
      const resolved = await accountIds(socket, lid);
      if (resolved.phone && !signal.aborted) this.store.rememberIdentity(lid, resolved.phone);
    }
  }
}
