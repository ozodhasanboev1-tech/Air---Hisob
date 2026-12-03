-- Bank transfers (perechisleniya) from dealers, 03.12.2026.
-- Izzat aka posts a bank «Prixod» in so'm with the payer under it. It waits (rate null, amount 0)
-- until Abdurahim writes the kurs for that day («27.11.26 Курс. 12040»); then amount = sum_uzs / rate
-- comes off the dealer's dollar balance. Kurs by day is kept in meta `dealerRates` {"YYYY-MM-DD": rate}.
alter table dealer_entries add column if not exists sum_uzs numeric;
alter table dealer_entries add column if not exists rate numeric;
alter table dealer_entries add column if not exists firm text not null default '';  -- whose account got it (Доктор-Фреш …)
insert into meta (key, value) values ('dealerRates', '{}'::jsonb) on conflict (key) do nothing;
