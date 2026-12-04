-- Third dealer balance (owner, 04.12.2026): Timson goods are owed in dollars but kept apart from
-- the dealer's other dollar debt. cur 'tim' = Timson dollars.
alter table dealer_entries drop constraint if exists dealer_entries_cur_check;
alter table dealer_entries add constraint dealer_entries_cur_check check (cur in ('usd', 'uzs', 'tim'));
