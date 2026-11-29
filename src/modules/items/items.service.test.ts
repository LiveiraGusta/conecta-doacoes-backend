import sharp from 'sharp';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fakeDb } from '../../../test/helpers/fake-db';
import { fakeStorage } from '../../../test/helpers/fake-storage';
import type { AuthUser, Item, ItemPhoto, ItemView } from '../../types';
import type { ItemEventsRepository } from './item-events.repository';
import type { ItemsRepository } from './items.repository';
import { abbreviateName } from './items.dto';
import { createItemsService } from './items.service';

const DONOR: AuthUser = { id: 'd1', role: 'DONOR', city: 'São Paulo', state: 'SP', ngoStatus: null };
const NGO_ATIVA: AuthUser = { id: 'n1', role: 'NGO', city: 'São Paulo', state: 'SP', ngoStatus: 'ATIVO' };
const NGO_PENDENTE: AuthUser = { ...NGO_ATIVA, id: 'n2', ngoStatus: 'PENDENTE_APROVACAO' };
const INPUT = { title: 'Casaco infantil', category: 'ROUPAS' as const };

let png: Buffer;
beforeAll(async () => {
  png = await sharp({ create: { width: 2400, height: 1200, channels: 3, background: '#f00' } }).png().toBuffer();
});

const VIEW: ItemView = {
  id: 'i1',
  donor_id: 'd1',
  title: 'Casaco',
  notes: null,
  donor_avatar_url: null,
  description: null,
  category: 'ROUPAS',
  city: 'São Paulo',
  state: 'SP',
  status: 'EM_PROGRESSO',
  selected_ngo_id: 'n1',
  created_at: new Date(),
  completed_at: null,
  moderation_status: 'VISIVEL',
  moderation_reason: null,
  donor_name: 'Marina Souza',
  photos: ['a', 'b', 'c'],
  photo_ids: ['1', '2', '3'],
  interests_count: 2,
  has_user_interest: true,
};

function setup(repo: Partial<ItemsRepository> = {}) {
  const storage = fakeStorage();
  const insertWithPhotos = vi.fn(async (_q: unknown, item: Partial<Item>, urls: string[]) => ({
    ...(item as Item),
    status: 'DISPONIVEL' as const,
    photos: urls.map((photo_url, i) => ({ id: String(i), photo_url }) as ItemPhoto),
  }));
  const eventsRepo = { insert: vi.fn(async () => {}) } as unknown as ItemEventsRepository;
  const itemsRepo = { insertWithPhotos, ...repo } as unknown as ItemsRepository;
  const service = createItemsService({ db: fakeDb(), itemsRepo, eventsRepo, storage });
  return { service, storage, insertWithPhotos, eventsRepo };
}

describe('itemsService.publish', () => {
  it.each([0, 2, 4])('INVALID_PHOTO_COUNT com %i fotos, sem subir nada', async (n) => {
    const { service, storage } = setup();
    await expect(service.publish(DONOR, INPUT, Array(n).fill(png))).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_PHOTO_COUNT',
    });
    expect(storage.files.size).toBe(0);
  });

  it('INVALID_PHOTO quando um arquivo não é imagem', async () => {
    const { service, storage } = setup();
    await expect(service.publish(DONOR, INPUT, [png, png, Buffer.from('%PDF-1.4')])).rejects.toMatchObject({
      code: 'INVALID_PHOTO',
    });
    expect(storage.files.size).toBe(0);
  });

  it('converte para webp com maior lado em 1600 px, sobe em <item_id>/ e grava o evento', async () => {
    const { service, storage, insertWithPhotos, eventsRepo } = setup();
    const item = await service.publish(DONOR, INPUT, [png, png, png]);

    const keys = [...storage.files.keys()];
    expect(keys).toHaveLength(3);
    for (const k of keys) expect(k).toMatch(new RegExp(`^items/${item.id}/[0-9a-f-]{36}\\.webp$`));

    const meta = await sharp(storage.files.get(keys[0]!)!.body).metadata();
    expect(meta).toMatchObject({ format: 'webp', width: 1600, height: 800 });

    expect(insertWithPhotos.mock.calls[0]![1]).toMatchObject({ city: 'São Paulo', state: 'SP', description: null });
    expect(eventsRepo.insert).toHaveBeenCalledWith(expect.anything(), {
      itemId: item.id,
      from: null,
      to: 'DISPONIVEL',
      actorId: DONOR.id,
    });
  });

  it('usa cidade/UF informadas no lugar das do doador', async () => {
    const { service, insertWithPhotos } = setup();
    await service.publish(DONOR, { ...INPUT, city: 'Campinas', state: 'SP' }, [png, png, png]);
    expect(insertWithPhotos.mock.calls[0]![1]).toMatchObject({ city: 'Campinas', state: 'SP' });
  });

  it('apaga as 3 fotos do Storage se a transação falhar', async () => {
    const { service, storage } = setup({
      insertWithPhotos: async () => {
        throw new Error('banco caiu');
      },
    });
    await expect(service.publish(DONOR, INPUT, [png, png, png])).rejects.toThrow('banco caiu');
    expect(storage.files.size).toBe(0);
  });

  it('apaga as fotos já enviadas se um dos uploads falhar', async () => {
    const { service, storage } = setup();
    storage.failNextUpload();
    await expect(service.publish(DONOR, INPUT, [png, png, png])).rejects.toThrow('upload falhou');
    expect(storage.files.size).toBe(0);
  });
});

describe('itemsService — contexto de quem vê', () => {
  const page = { total: 1, rows: [VIEW] };

  it('ONG ativa vê has_user_interest e is_selected', async () => {
    const { service } = setup({ findFeed: async () => page });
    const { rows } = await service.feed(NGO_ATIVA, { limit: 30, offset: 0 });
    expect(rows[0]).toMatchObject({ has_user_interest: true, is_selected: true });
  });

  it('ONG pendente recebe has_user_interest = false', async () => {
    const { service } = setup({ findFeed: async () => page });
    const { rows } = await service.feed(NGO_PENDENTE, { limit: 30, offset: 0 });
    expect(rows[0]).toMatchObject({ has_user_interest: false, is_selected: false });
  });

  it('feed usa a cidade/UF do usuário logado', async () => {
    const findFeed = vi.fn(async () => page);
    const { service } = setup({ findFeed });
    await service.feed({ ...DONOR, city: 'Recife', state: 'PE' }, { limit: 30, offset: 0 });
    expect(findFeed).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ city: 'Recife', state: 'PE' }));
  });

  it('detail: ITEM_NOT_FOUND', async () => {
    const { service } = setup({ findView: async () => null });
    await expect(service.detail(DONOR, 'x')).rejects.toMatchObject({ status: 404, code: 'ITEM_NOT_FOUND' });
  });
});

describe('abbreviateName', () => {
  it.each([
    ['Marina Souza', 'Marina S.'],
    ['Ana Maria de oliveira', 'Ana O.'],
    ['  Pedro  ', 'Pedro'],
  ])('%s → %s', (full, short) => expect(abbreviateName(full)).toBe(short));
});

describe('itemsService — o doador edita e remove', () => {
  const ITEM: Item = { ...VIEW, status: 'DISPONIVEL', selected_ngo_id: null, deleted_at: null };
  const editRepo = (item: Item | null, extra: Partial<ItemsRepository> = {}) => ({
    lockById: vi.fn(async () => item),
    findById: vi.fn(async () => item),
    findView: vi.fn(async () => (item ? { ...VIEW, ...item } : null)),
    updateFields: vi.fn(async (_q: unknown, _id: string, patch: object) => ({ ...item!, ...patch })),
    deleteInterestsOutsideRegion: vi.fn(async () => 0),
    replacePhotos: vi.fn(async () => ({ photos: [], oldUrls: ['https://storage.test/items/i1/velha.webp'] })),
    softDelete: vi.fn(async () => {}),
    ...extra,
  });

  it.each([
    ['inexistente', null, DONOR, 'ITEM_NOT_FOUND'],
    ['já removido', { ...ITEM, deleted_at: new Date() }, DONOR, 'ITEM_NOT_FOUND'],
    ['de outro doador', ITEM, { ...DONOR, id: 'd2' }, 'FORBIDDEN'],
    ['oculto pela moderação', { ...ITEM, moderation_status: 'OCULTO' as const }, DONOR, 'ITEM_UNDER_REVIEW'],
    ['removido pela moderação', { ...ITEM, moderation_status: 'REMOVIDO' as const }, DONOR, 'ITEM_REMOVED'],
    ['doado', { ...ITEM, status: 'DOADO' as const }, DONOR, 'ITEM_NOT_AVAILABLE'],
  ])('update: item %s → %s', async (_name, item, who, code) => {
    const repo = editRepo(item);
    const { service } = setup(repo);
    await expect(service.update(who, 'i1', { title: 'Novo' })).rejects.toMatchObject({ code });
    expect(repo.updateFields).not.toHaveBeenCalled();
  });

  it('update: em negociação, mudar de cidade dá ITEM_LOCATION_LOCKED', async () => {
    const repo = editRepo({ ...ITEM, status: 'EM_PROGRESSO', selected_ngo_id: 'n1' });
    const { service } = setup(repo);
    await expect(service.update(DONOR, 'i1', { city: 'Campinas', state: 'SP' })).rejects.toMatchObject({
      code: 'ITEM_LOCATION_LOCKED',
    });
    await service.update(DONOR, 'i1', { notes: 'Portaria' });
    expect(repo.updateFields).toHaveBeenCalledTimes(1);
  });

  it('update: mudar de cidade limpa as curtidas de fora; manter a cidade, não', async () => {
    const repo = editRepo(ITEM);
    const { service } = setup(repo);
    await service.update(DONOR, 'i1', { city: 'São Paulo', state: 'SP' });
    expect(repo.deleteInterestsOutsideRegion).not.toHaveBeenCalled();
    await service.update(DONOR, 'i1', { city: 'Campinas', state: 'SP' });
    expect(repo.deleteInterestsOutsideRegion).toHaveBeenCalledWith(expect.anything(), 'i1', 'Campinas', 'SP');
  });

  it('replacePhotos: sobe as novas e apaga as antigas depois do commit', async () => {
    const repo = editRepo(ITEM);
    const { service, storage } = setup(repo);
    storage.files.set('items/i1/velha.webp', { body: png, contentType: 'image/webp' });
    await service.replacePhotos(DONOR, 'i1', [png, png, png]);
    expect(storage.files.has('items/i1/velha.webp')).toBe(false);
    expect([...storage.files.keys()].filter((k) => k.startsWith('items/i1/'))).toHaveLength(3);
  });

  it('replacePhotos: falha na transação apaga as fotos novas e mantém as antigas', async () => {
    const repo = editRepo(ITEM, { replacePhotos: vi.fn(async () => Promise.reject(new Error('db caiu'))) });
    const { service, storage } = setup(repo);
    storage.files.set('items/i1/velha.webp', { body: png, contentType: 'image/webp' });
    await expect(service.replacePhotos(DONOR, 'i1', [png, png, png])).rejects.toThrow('db caiu');
    expect([...storage.files.keys()]).toEqual(['items/i1/velha.webp']);
  });

  it('replacePhotos: de outro doador não sobe nada', async () => {
    const { service, storage } = setup(editRepo(ITEM));
    await expect(service.replacePhotos({ ...DONOR, id: 'd2' }, 'i1', [png, png, png])).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(storage.files.size).toBe(0);
  });

  it('remove: só DISPONIVEL; grava o evento EXCLUIDO', async () => {
    const repo = editRepo(ITEM);
    const { service, eventsRepo } = setup(repo);
    await service.remove(DONOR, 'i1');
    expect(repo.softDelete).toHaveBeenCalledWith(expect.anything(), 'i1');
    expect(eventsRepo.insert).toHaveBeenCalledWith(expect.anything(), {
      itemId: 'i1',
      from: 'DISPONIVEL',
      to: 'EXCLUIDO',
      actorId: 'd1',
    });

    const busy = setup(editRepo({ ...ITEM, status: 'EM_PROGRESSO', selected_ngo_id: 'n1' }));
    await expect(busy.service.remove(DONOR, 'i1')).rejects.toMatchObject({ code: 'ITEM_NOT_AVAILABLE' });
  });

  it('detail: item removido pelo doador é 404, salvo para o Admin', async () => {
    const removed = { ...VIEW, deleted_at: new Date() };
    const { service } = setup({ findView: async () => removed });
    await expect(service.detail(DONOR, 'i1')).rejects.toMatchObject({ code: 'ITEM_NOT_FOUND' });
    await expect(service.detail({ ...DONOR, id: 'a1', role: 'ADMIN' }, 'i1')).resolves.toMatchObject({ id: 'i1' });
  });
});
