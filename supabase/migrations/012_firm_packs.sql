-- Price list per firm (owner, 12.12.2026): pieces per box for each product, so the app shows
-- both the piece price and the box price. firms.prices stays in the firm's own unit
-- (box by default, piece for unit 'dona'); packs = { "<product>": <pieces per box> }.
alter table firms add column if not exists packs jsonb not null default '{}'::jsonb;
update firms set packs = '{"морфоз сп 400": 24, "морфоз ш/н 1л": 12}'::jsonb where id = 'morfose' and packs = '{}'::jsonb;
