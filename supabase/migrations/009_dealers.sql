-- Dealers (dillerlar): customers we ship goods to, from the Telegram group «Хисоб китоблар»
-- (owner, 03.12.2026). Each dealer has two separate balances: so'm (SA, LEAF goods) and dollars
-- (everything else), as in Izzat aka's notebook. This is money owed TO us, unlike `entries`.
--
-- dealer_entries.kind:
--   opening  — the balance carried over from the notebook (signed); entries dated on or before it
--              are already inside it and do not count again
--   shipment — goods sent to the dealer (+ amount)
--   payment  — money from the dealer, method naqd | perechisleniya (− amount; a negative amount
--              is money given back and adds to the balance)
--   adjust   — a hand correction (signed)

create table if not exists dealers (
  id         text primary key,
  name       text not null,
  region     text not null default '',
  phone      text not null default '',
  aliases    text[] not null default '{}',   -- other spellings seen in the group (Latin / Cyrillic)
  sort       int not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists dealer_entries (
  id         text primary key,               -- tg-<chat>-<msg>[-n] or app-…
  dealer     text not null references dealers(id) on update cascade on delete cascade,
  cur        text not null check (cur in ('usd', 'uzs')),
  kind       text not null check (kind in ('opening', 'shipment', 'payment', 'adjust')),
  method     text check (method in ('naqd', 'perechisleniya')),
  date       date not null,
  amount     numeric not null default 0,
  items      jsonb not null default '[]',     -- invoice lines [{name, qty, price, sum}]
  note       text not null default '',
  doubt      text,                            -- what to check by hand (unclear digit, unknown dealer…)
  source     text not null default 'app',
  sender     text,
  original   jsonb,                           -- {text, photo, from, at, editedAt, history}
  created_at bigint not null default (extract(epoch from now()) * 1000)::bigint,
  updated_at timestamptz not null default now()
);
create index if not exists dealer_entries_dealer_date on dealer_entries (dealer, cur, date);

alter table dealers enable row level security;
alter table dealer_entries enable row level security;
revoke all on dealers, dealer_entries from anon, authenticated;
grant all on dealers, dealer_entries to service_role;

-- Which group holds the dealer posts, and who writes what there.
insert into meta (key, value) values ('dealersGroup', jsonb_build_object(
  'chat_id', -4955532119,
  'kassa', 'muhammad|мухаммад|abdurahim|абдурахим|абдураҳим',
  'photos', 'izzat|иззат'
)) on conflict (key) do nothing;
