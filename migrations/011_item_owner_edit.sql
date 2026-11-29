-- 011_item_owner_edit.sql — O doador edita ou remove a própria doação.

-- Remoção lógica pelo doador (só item DISPONIVEL): some do feed, das listas e do detalhe; o Admin ainda vê.
-- Mantém item_events, reports e chats ligados ao item.
ALTER TABLE items ADD COLUMN deleted_at TIMESTAMPTZ;
-- Última edição pelo doador (textos, categoria, local ou fotos).
ALTER TABLE items ADD COLUMN updated_at TIMESTAMPTZ;
