import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { User } from '../../src/types';
import { buildTestApp, closeTestApp, resetDb, type TestContext } from '../helpers/app';
import { expectContract } from '../helpers/contract';
import { addInterest, authHeader, createAdmin, createDonor, createItem, createNgo, imageBuffer } from '../helpers/factories';
import { multipart, type FilePart } from '../helpers/multipart';

type Who = Pick<User, 'id' | 'role'>;

describe('Doador edita e remove a própria doação', () => {
  let ctx: TestContext;
  let donor: User;
  let ngo: User;
  let jpg: Buffer;

  beforeAll(async () => {
    ctx = await buildTestApp();
    jpg = await imageBuffer('jpeg', 64);
  });
  afterAll(() => closeTestApp(ctx));
  beforeEach(async () => {
    await resetDb(ctx.db);
    ctx.storage.files.clear();
    donor = await createDonor(ctx.db);
    ngo = await createNgo(ctx.db);
  });

  const call = (method: 'GET' | 'PATCH' | 'DELETE' | 'POST', url: string, user: Who, payload?: object) =>
    ctx.app.inject({ method, url: `/api/v1${url}`, headers: authHeader(ctx.app, user), payload });

  const putPhotos = (itemId: string, user: Who, n = 3) => {
    const files: FilePart[] = Array.from({ length: n }, (_, i) => ({
      field: 'photos',
      filename: `foto${i}.jpg`,
      content: jpg,
      contentType: 'image/jpeg',
    }));
    const body = multipart({}, files);
    return ctx.app.inject({
      method: 'PUT',
      url: `/api/v1/items/${itemId}/photos`,
      payload: body.payload,
      headers: { ...body.headers, ...authHeader(ctx.app, user) },
    });
  };

  const moderation = (itemId: string, status: 'OCULTO' | 'REMOVIDO') =>
    ctx.db.sql`UPDATE items SET moderation_status = ${status} WHERE id = ${itemId}`;

  describe('PATCH /items/:itemId', () => {
    it('200: muda só os campos enviados, apaga a descrição com null e marca updated_at', async () => {
      const item = await createItem(ctx.db, donor, { title: 'Casaco', notes: 'Retirar à tarde' });
      const res = await call('PATCH', `/items/${item.id}`, donor, {
        title: 'Casaco infantil',
        description: null,
        category: 'BRINQUEDOS',
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        title: 'Casaco infantil',
        description: null,
        notes: 'Retirar à tarde',
        category: 'BRINQUEDOS',
      });
      expect(res.json().updated_at).not.toBeNull();
      await expectContract(res, 'PATCH', '/items/{itemId}');

      expect((await call('GET', `/items/${item.id}`, ngo)).json()).toMatchObject({ title: 'Casaco infantil' });
    });

    it('EM_PROGRESSO: edita os textos, mas a cidade fica travada (409 ITEM_LOCATION_LOCKED)', async () => {
      const item = await createItem(ctx.db, donor, { status: 'EM_PROGRESSO', selected_ngo_id: ngo.id });
      expect((await call('PATCH', `/items/${item.id}`, donor, { notes: 'Portaria' })).statusCode).toBe(200);

      const moved = await call('PATCH', `/items/${item.id}`, donor, { city: 'Campinas', state: 'SP' });
      expect(moved.statusCode).toBe(409);
      expect(moved.json().error).toBe('ITEM_LOCATION_LOCKED');
      // Mesma cidade não conta como mudança.
      const same = await call('PATCH', `/items/${item.id}`, donor, { city: donor.city, state: donor.state });
      expect(same.statusCode).toBe(200);
    });

    it('mudar de cidade apaga as curtidas de ONGs de fora e o item sai do feed antigo', async () => {
      const item = await createItem(ctx.db, donor);
      const campinas = await createNgo(ctx.db, { city: 'Campinas', state: 'SP' });
      await addInterest(ctx.db, item.id, ngo.id);
      await addInterest(ctx.db, item.id, campinas.id);

      const res = await call('PATCH', `/items/${item.id}`, donor, { city: 'Campinas', state: 'SP' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ city: 'Campinas', state: 'SP', interests_count: 1 });

      const likes = await ctx.db.sql<{ ngo_id: string }[]>`SELECT ngo_id FROM item_interests WHERE item_id = ${item.id}`;
      expect(likes.map((l) => l.ngo_id)).toEqual([campinas.id]);
      expect((await call('GET', '/items/feed', ngo)).json().total).toBe(0);
      expect((await call('GET', '/items/feed', campinas)).json().total).toBe(1);
    });

    it.each([
      ['sem campos', {}],
      ['cidade sem UF', { city: 'Campinas' }],
      ['título curto', { title: 'ab' }],
    ])('400 %s', async (_name, body) => {
      const item = await createItem(ctx.db, donor);
      expect((await call('PATCH', `/items/${item.id}`, donor, body)).statusCode).toBe(400);
    });

    it('403 para outro doador e para ONG; 404 para item inexistente', async () => {
      const item = await createItem(ctx.db, donor);
      const other = await createDonor(ctx.db);
      expect((await call('PATCH', `/items/${item.id}`, other, { title: 'Meu agora' })).statusCode).toBe(403);
      expect((await call('PATCH', `/items/${item.id}`, ngo, { title: 'Meu agora' })).statusCode).toBe(403);
      const missing = await call('PATCH', `/items/${randomUUID()}`, donor, { title: 'Nada' });
      expect(missing.statusCode).toBe(404);
    });

    it.each([
      ['DOADO', 'ITEM_NOT_AVAILABLE'],
      ['OCULTO', 'ITEM_UNDER_REVIEW'],
      ['REMOVIDO', 'ITEM_REMOVED'],
    ] as const)('409 com o item %s', async (state, code) => {
      const item = await createItem(ctx.db, donor, state === 'DOADO' ? { status: 'DOADO', selected_ngo_id: ngo.id } : {});
      if (state !== 'DOADO') await moderation(item.id, state);
      const res = await call('PATCH', `/items/${item.id}`, donor, { title: 'Outro título' });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe(code);
    });
  });

  describe('PUT /items/:itemId/photos', () => {
    it('200: troca as 3 fotos e apaga as antigas do Storage', async () => {
      const item = await createItem(ctx.db, donor);
      ctx.storage.files.set(`items/${item.id}/0.webp`, { body: jpg, contentType: 'image/webp' });

      const res = await putPhotos(item.id, donor);
      expect(res.statusCode).toBe(200);
      const photos = res.json().photos as { photo_url: string }[];
      expect(photos).toHaveLength(3);
      for (const p of photos) expect(p.photo_url).toMatch(new RegExp(`/items/${item.id}/[0-9a-f-]+\\.webp$`));
      expect(ctx.storage.files.has(`items/${item.id}/0.webp`)).toBe(false);
      expect(ctx.storage.files.size).toBe(3);
      await expectContract(res, 'PUT', '/items/{itemId}/photos');
    });

    it('400 INVALID_PHOTO_COUNT com 2 fotos; 403 para outro doador, sem subir nada', async () => {
      const item = await createItem(ctx.db, donor);
      const two = await putPhotos(item.id, donor, 2);
      expect(two.statusCode).toBe(400);
      expect(two.json().error).toBe('INVALID_PHOTO_COUNT');

      const other = await createDonor(ctx.db);
      expect((await putPhotos(item.id, other)).statusCode).toBe(403);
      expect(ctx.storage.files.size).toBe(0);
    });
  });

  describe('DELETE /items/:itemId', () => {
    it('204: some do feed, de Minhas doações, do público e do detalhe; o Admin ainda vê; evento gravado', async () => {
      const item = await createItem(ctx.db, donor);
      await addInterest(ctx.db, item.id, ngo.id);

      const res = await call('DELETE', `/items/${item.id}`, donor);
      expect(res.statusCode).toBe(204);
      await expectContract(res, 'DELETE', '/items/{itemId}');

      expect((await call('GET', '/items/feed', ngo)).json().total).toBe(0);
      expect((await call('GET', '/items/me', donor)).json().total).toBe(0);
      expect((await call('GET', '/items/me', ngo)).json().total).toBe(0);
      expect((await call('GET', `/items/${item.id}`, donor)).statusCode).toBe(404);
      expect((await call('GET', `/items/${item.id}`, ngo)).statusCode).toBe(404);
      expect((await ctx.app.inject({ method: 'GET', url: `/api/v1/public/items/${item.id}` })).statusCode).toBe(404);
      expect((await call('GET', `/items/${item.id}`, await createAdmin(ctx.db))).statusCode).toBe(200);

      const other = await createNgo(ctx.db);
      expect((await call('POST', `/items/${item.id}/interest`, other)).statusCode).toBe(404);
      expect((await call('DELETE', `/items/${item.id}`, donor)).statusCode).toBe(404);

      const events = await ctx.db.sql`SELECT from_status, to_status, actor_id FROM item_events WHERE item_id = ${item.id}`;
      expect(events).toEqual([{ from_status: 'DISPONIVEL', to_status: 'EXCLUIDO', actor_id: donor.id }]);
    });

    it('409 ITEM_NOT_AVAILABLE em negociação e doado; 403 para outro doador', async () => {
      const negotiating = await createItem(ctx.db, donor, { status: 'EM_PROGRESSO', selected_ngo_id: ngo.id });
      const donated = await createItem(ctx.db, donor, { status: 'DOADO', selected_ngo_id: ngo.id });
      for (const item of [negotiating, donated]) {
        const res = await call('DELETE', `/items/${item.id}`, donor);
        expect(res.statusCode).toBe(409);
        expect(res.json().error).toBe('ITEM_NOT_AVAILABLE');
      }
      const item = await createItem(ctx.db, donor);
      expect((await call('DELETE', `/items/${item.id}`, await createDonor(ctx.db))).statusCode).toBe(403);
    });

    it('409 ITEM_UNDER_REVIEW com o anúncio oculto pela moderação', async () => {
      const item = await createItem(ctx.db, donor);
      await moderation(item.id, 'OCULTO');
      const res = await call('DELETE', `/items/${item.id}`, donor);
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('ITEM_UNDER_REVIEW');
    });
  });
});
