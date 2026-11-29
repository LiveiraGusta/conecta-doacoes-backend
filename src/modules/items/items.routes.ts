import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { requireRole, userRateLimitKey } from '../../core/auth';
import { errorResponses, ItemIdParams } from '../../core/dto';
import { env } from '../../core/env';
import type { ItemsController } from './items.controller';
import {
  FeedQuery,
  ItemDetailDto,
  ItemDto,
  ItemListDto,
  MyItemsQuery,
  PublicFeedQuery,
  PublicItemDto,
  PublicItemListDto,
  UpdateItemBody,
} from './items.dto';

export function itemsRoutes(app: FastifyInstance, ctrl: ItemsController) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post('/items', {
    preHandler: [requireRole('DONOR')],
    config: {
      rateLimit: { max: env.ITEMS_RATE_LIMIT_MAX, timeWindow: '1 minute', keyGenerator: userRateLimitKey },
    },
    schema: {
      tags: ['Items'],
      summary: 'Publicar item com exatamente 3 fotos (DONOR) — multipart/form-data, campo `photos` ×3',
      consumes: ['multipart/form-data'],
      response: { 201: ItemDto, ...errorResponses(400, 401, 403, 413, 429) },
    },
    handler: ctrl.publish,
  });

  r.get('/items/feed', {
    preHandler: [requireRole('DONOR', 'NGO')],
    schema: {
      tags: ['Items'],
      summary: 'Feed da cidade/UF do usuário logado',
      querystring: FeedQuery,
      response: { 200: ItemListDto, ...errorResponses(400, 401, 403) },
    },
    handler: ctrl.feed,
  });

  r.get('/items/me', {
    preHandler: [requireRole('DONOR', 'NGO')],
    schema: {
      tags: ['Items'],
      summary: 'Minhas doações (DONOR) ou meus interesses (NGO)',
      querystring: MyItemsQuery,
      response: { 200: ItemListDto, ...errorResponses(400, 401, 403) },
    },
    handler: ctrl.mine,
  });

  // ── Visitante (sem login): DTO próprio, sem doador, observações nem contagem de interessadas ──
  const publicConfig = { public: true, rateLimit: { max: env.PUBLIC_RATE_LIMIT_MAX, timeWindow: '1 minute' } };

  r.get('/public/items', {
    config: publicConfig,
    schema: {
      tags: ['Public'],
      summary: 'Feed para visitante: todas as cidades, itens DISPONIVEL e EM_PROGRESSO',
      security: [],
      querystring: PublicFeedQuery,
      response: { 200: PublicItemListDto, ...errorResponses(400, 429) },
    },
    handler: ctrl.publicFeed,
  });

  r.get('/public/items/:itemId', {
    config: publicConfig,
    schema: {
      tags: ['Public'],
      summary: 'Detalhe para visitante (só itens que estão no feed)',
      security: [],
      params: ItemIdParams,
      response: { 200: PublicItemDto, ...errorResponses(400, 404, 429) },
    },
    handler: ctrl.publicDetail,
  });

  // ── Doador edita ou remove a própria doação ──
  r.patch('/items/:itemId', {
    preHandler: [requireRole('DONOR')],
    schema: {
      tags: ['Items'],
      summary: 'Editar a própria doação: textos, categoria e local (DONOR, item DISPONIVEL ou EM_PROGRESSO)',
      params: ItemIdParams,
      body: UpdateItemBody,
      response: { 200: ItemDetailDto, ...errorResponses(400, 401, 403, 404, 409) },
    },
    handler: ctrl.update,
  });

  r.put('/items/:itemId/photos', {
    preHandler: [requireRole('DONOR')],
    config: {
      rateLimit: { max: env.ITEMS_RATE_LIMIT_MAX, timeWindow: '1 minute', keyGenerator: userRateLimitKey },
    },
    schema: {
      tags: ['Items'],
      summary: 'Trocar as 3 fotos da própria doação (DONOR) — multipart/form-data, campo `photos` ×3',
      consumes: ['multipart/form-data'],
      params: ItemIdParams,
      response: { 200: ItemDetailDto, ...errorResponses(400, 401, 403, 404, 409, 413, 429) },
    },
    handler: ctrl.replacePhotos,
  });

  r.delete('/items/:itemId', {
    preHandler: [requireRole('DONOR')],
    schema: {
      tags: ['Items'],
      summary: 'Remover a própria doação do feed (DONOR, só item DISPONIVEL)',
      params: ItemIdParams,
      response: { 204: z.null().describe('Doação removida'), ...errorResponses(400, 401, 403, 404, 409) },
    },
    handler: ctrl.remove,
  });

  r.get('/items/:itemId', {
    schema: {
      tags: ['Items'],
      summary: 'Detalhe do item',
      params: ItemIdParams,
      response: { 200: ItemDetailDto, ...errorResponses(400, 401, 404) },
    },
    handler: ctrl.detail,
  });
}
