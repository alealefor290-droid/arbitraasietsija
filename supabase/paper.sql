-- Arbit: Paper tracking – A-luokan ehdotusten pysyvä seuranta ilman oikeita panoksia.
-- Aja Supabase → SQL Editor → New query → liitä → Run (setup.sql pitää olla ajettu ensin). Voi ajaa uudelleen.
--
-- Periaatteet (tietokanta valvoo, ei vain sovellus):
--   * Ennusteen tiedot ovat muuttumattomia lisäyksen jälkeen. Rivejä ei voi poistaa.
--   * Ehdotus hyväksytään vain, jos se on tallennettu ENNEN ottelun alkua (logged_at < commence_time).
--   * Sama ottelu + markkina + linja + valinta tallentuu vain kerran (uniq_key).
--   * Viimeisin havaittu kerroin (close_*) päivittyy vain ennen ottelun alkua; tulos asetetaan vain kerran ja vasta alun jälkeen.
--   * Puuttuva tulos = 'missing' (ei voitto, ei mitätöity veto), puuttuva havainto = null. Kumpikaan ei ole onnistunut havainto.
--   * Vedonvälittäjät: suositushetken kaikkien välittäjien kertoimet (books), The Odds API:n paras kerroin (best_api_*) ja
--     käyttäjälle saatavilla oleva paras kerroin (best_user_*) erikseen. API:ssa näkyminen ei tee kertoimesta käyttäjälle saatavaa.
--   * Kerroinhistoria (arbit_paper_odds): A-otteluiden kaikkien vedonvälittäjien kertoimet ajan mukaan, vain muutokset tallennetaan.
--   * close_* EI ole varmistettu sulkeutumishetken kerroin (closing odds) vaan viimeisin ennen alkua HAVAITTU kerroin;
--     havaintoaika close_*_seen_at. Kolme vertailuhintaa, kukin saman vedonvälittäjän omasta hinnasta: moottorin välittäjä (close_*),
--     paras käyttäjälle saatava välittäjä (close_user_*) ja markkinan terävä marginaaliton hinta (close_fair_*).
--   * The Odds API -kulutus (arbit_oa_usage): jokainen haku, hinta ja jäljellä oleva saldo.
-- Taustahaku kirjoittaa service-avaimella. Sovellus lukee vain ylläpitäjän funktioilla arbit_paper_list ja arbit_oa_usage_list.

create table if not exists public.arbit_paper (
  id bigserial primary key,
  uniq_key text not null unique,                 -- päivä|koti|vieras|markkina|linja|valinnan rooli (normalisoitu)
  -- ottelu
  event_key text not null,
  source_event_id text,
  sport_key text, league text,
  home text not null, away text not null,
  commence_time timestamptz not null,
  -- markkina ja valinta
  market text not null,                          -- h2h, h2h_3_way, totals, spreads
  line numeric,
  selection text not null,                       -- lähteen nimi (joukkue, Draw, Over, Under)
  selection_role text not null,                  -- H, D, A, Over, Under
  -- tarjottu kerroin (ensimmäinen havainto, jolloin moottori antoi A-luokan)
  book_key text not null, book_title text,
  odds numeric not null check (odds > 1),        -- vedonvälittäjän kerroin
  odds_eff numeric not null check (odds_eff > 1),-- komissio vähennetty (pörssit); muuten = odds
  odds_updated_at timestamptz,                   -- lähteen ilmoittama päivitysaika (Kambi/Veikkaus: hakuhetki)
  logged_at timestamptz not null,                -- havaintohetki (taustahaun ajo)
  inserted_at timestamptz not null default now(),-- tietokantaan kirjoitus (voi olla myöhemmin, jos yhteys katkesi)
  -- moottorin arvio havaintohetkellä
  cls text not null check (cls = 'A'),
  p numeric not null check (p > 0 and p < 1),
  p_low numeric, p_high numeric, p_market numeric, p_model numeric,
  fair_odds numeric not null, ev numeric not null, ev_low numeric,
  coverage numeric, n_books int, sharp_ref text,
  probs jsonb,                                   -- markkinan kaikkien valintojen todennäköisyydet
  engine_version text not null,                  -- moottorin, mallin, luokittelijan ja kalibroinnin tiiviste
  app_commit text,
  -- saatavuus käyttäjälle
  available boolean,                             -- true/false; null = ei voitu todeta
  availability jsonb,                            -- {in_user_books, fresh, age_s, age_known, source, max_age_s}
  -- viimeisin havaittu kerroin samalta vedonvälittäjältä ja markkinalta ennen alkua (ei varmistettu sulkeutumishetken kerroin)
  close_odds numeric, close_odds_eff numeric,
  close_seen_at timestamptz,
  close_fair_odds numeric,                       -- terävä marginaaliton hinta (jos saatavilla)
  -- tulos
  result text check (result in ('won', 'lost', 'void', 'missing')),
  result_score text, result_source text, result_note text,
  settled_at timestamptz,
  constraint arbit_paper_before_start check (logged_at < commence_time),
  constraint arbit_paper_close_before_start check (close_seen_at is null or close_seen_at < commence_time)
);
-- Vedonvälittäjät ja kaksi muuta vertailuhintaa (lisätty 2026-12). add column if not exists: toimii myös, jos taulu on jo olemassa.
alter table public.arbit_paper add column if not exists oa_event_id text;          -- The Odds API -ottelun tunniste (tiheä seuranta)
alter table public.arbit_paper add column if not exists oa_sport_key text;
alter table public.arbit_paper add column if not exists n_api_books int;           -- montako The Odds API -välittäjää tarjosi valintaa
alter table public.arbit_paper add column if not exists best_api_odds numeric;     -- paras tuore The Odds API -kerroin (EI tarkoita saatavilla käyttäjälle)
alter table public.arbit_paper add column if not exists best_api_book text;
alter table public.arbit_paper add column if not exists best_user_odds numeric;    -- paras kerroin käyttäjän vedonvälittäjiltä (tuore)
alter table public.arbit_paper add column if not exists best_user_odds_eff numeric;
alter table public.arbit_paper add column if not exists best_user_book text;
alter table public.arbit_paper add column if not exists books jsonb;               -- [{k,t,o,oe,src,upd,age_s,fresh,user}] suositushetkellä
alter table public.arbit_paper add column if not exists close_user_odds numeric;   -- best_user_book:n oma viimeisin havaittu kerroin
alter table public.arbit_paper add column if not exists close_user_odds_eff numeric;
alter table public.arbit_paper add column if not exists close_user_seen_at timestamptz;
alter table public.arbit_paper add column if not exists close_fair_seen_at timestamptz;
do $$ begin
  alter table public.arbit_paper add constraint arbit_paper_close_user_before_start check (close_user_seen_at is null or close_user_seen_at < commence_time);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.arbit_paper add constraint arbit_paper_close_fair_before_start check (close_fair_seen_at is null or close_fair_seen_at < commence_time);
exception when duplicate_object then null; end $$;

create index if not exists arbit_paper_commence on public.arbit_paper (commence_time);
comment on column public.arbit_paper.close_odds is 'Viimeisin ennen alkua havaittu kerroin, sama vedonvälittäjä (book_key) ja markkina. EI varmistettu sulkeutumishetken kerroin. Havaintoaika close_seen_at.';
comment on column public.arbit_paper.close_user_odds is 'Viimeisin ennen alkua havaittu kerroin, vedonvälittäjä best_user_book. EI varmistettu sulkeutumishetken kerroin. Havaintoaika close_user_seen_at.';
comment on column public.arbit_paper.close_fair_odds is 'Terävien (Pinnacle, Betfair, Matchbook, Smarkets) marginaaliton hinta viimeisimmästä havainnosta ennen alkua. Havaintoaika close_fair_seen_at.';
comment on column public.arbit_paper.best_user_odds is 'Paras tuore kerroin käyttäjän itse valitsemilta vedonvälittäjiltä (asetus paper_books). Null, jos lista puuttuu.';
comment on column public.arbit_paper.best_api_odds is 'Paras tuore The Odds API -kerroin (eu). EI tarkoita, että kerroin olisi käyttäjälle saatavilla.';
create index if not exists arbit_paper_open on public.arbit_paper (result) where result is null;
alter table public.arbit_paper enable row level security;

-- Muuttumattomuus: ennustesarakkeet lukittu, havaitut kertoimet vain ennen alkua, tulos vain kerran ja vasta alun jälkeen
create or replace function public.arbit_paper_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'arbit_paper: rivejä ei poisteta'; end if;
  if tg_op = 'INSERT' then
    if new.logged_at > now() + interval '5 minutes' then raise exception 'arbit_paper: havaintoaika tulevaisuudessa'; end if;
    if new.result is not null or new.close_odds is not null or new.close_user_odds is not null or new.close_fair_odds is not null then
      raise exception 'arbit_paper: tulos ja havaitut kertoimet lisätään vasta myöhemmin'; end if;
    return new;
  end if;
  if (new.uniq_key, new.event_key, new.source_event_id, new.sport_key, new.league, new.home, new.away, new.commence_time, new.market, new.line,
      new.selection, new.selection_role, new.book_key, new.book_title, new.odds, new.odds_eff, new.odds_updated_at, new.logged_at, new.inserted_at,
      new.cls, new.p, new.p_low, new.p_high, new.p_market, new.p_model, new.fair_odds, new.ev, new.ev_low, new.coverage, new.n_books, new.sharp_ref,
      new.probs, new.engine_version, new.app_commit, new.available, new.availability,
      new.oa_event_id, new.oa_sport_key, new.n_api_books, new.best_api_odds, new.best_api_book, new.best_user_odds, new.best_user_odds_eff,
      new.best_user_book, new.books)
     is distinct from
     (old.uniq_key, old.event_key, old.source_event_id, old.sport_key, old.league, old.home, old.away, old.commence_time, old.market, old.line,
      old.selection, old.selection_role, old.book_key, old.book_title, old.odds, old.odds_eff, old.odds_updated_at, old.logged_at, old.inserted_at,
      old.cls, old.p, old.p_low, old.p_high, old.p_market, old.p_model, old.fair_odds, old.ev, old.ev_low, old.coverage, old.n_books, old.sharp_ref,
      old.probs, old.engine_version, old.app_commit, old.available, old.availability,
      old.oa_event_id, old.oa_sport_key, old.n_api_books, old.best_api_odds, old.best_api_book, old.best_user_odds, old.best_user_odds_eff,
      old.best_user_book, old.books) then
    raise exception 'arbit_paper: tallennettua ennustetta ei voi muuttaa';
  end if;
  -- kolme viimeisintä havaittua kerrointa, kukin omalla havaintoajallaan: vain uudempi havainto ja vain ennen alkua
  if (new.close_odds, new.close_odds_eff, new.close_seen_at) is distinct from (old.close_odds, old.close_odds_eff, old.close_seen_at)
     and (now() >= old.commence_time or new.close_seen_at is null or new.close_seen_at < coalesce(old.close_seen_at, '-infinity')) then
    raise exception 'arbit_paper: havaittua kerrointa voi päivittää vain uudemmalla havainnolla ennen ottelun alkua';
  end if;
  if (new.close_user_odds, new.close_user_odds_eff, new.close_user_seen_at) is distinct from (old.close_user_odds, old.close_user_odds_eff, old.close_user_seen_at)
     and (now() >= old.commence_time or new.close_user_seen_at is null or new.close_user_seen_at < coalesce(old.close_user_seen_at, '-infinity')) then
    raise exception 'arbit_paper: käyttäjän välittäjän havaittua kerrointa voi päivittää vain uudemmalla havainnolla ennen ottelun alkua';
  end if;
  if (new.close_fair_odds, new.close_fair_seen_at) is distinct from (old.close_fair_odds, old.close_fair_seen_at)
     and (now() >= old.commence_time or new.close_fair_seen_at is null or new.close_fair_seen_at < coalesce(old.close_fair_seen_at, '-infinity')) then
    raise exception 'arbit_paper: markkinan havaittua hintaa voi päivittää vain uudemmalla havainnolla ennen ottelun alkua';
  end if;
  if (new.result, new.result_score, new.result_source, new.result_note, new.settled_at) is distinct from (old.result, old.result_score, old.result_source, old.result_note, old.settled_at)
     and (old.result is not null or now() < old.commence_time) then
    raise exception 'arbit_paper: tulos asetetaan vain kerran ja vasta ottelun alun jälkeen';
  end if;
  return new;
end $$;
drop trigger if exists arbit_paper_guard on public.arbit_paper;
create trigger arbit_paper_guard before insert or update or delete on public.arbit_paper for each row execute function public.arbit_paper_guard();
-- TRUNCATE ohittaa rivitriggerit: estetään erikseen
create or replace function public.arbit_paper_no_truncate() returns trigger language plpgsql as $$
begin raise exception '%: tyhjennys estetty', tg_table_name; end $$;
drop trigger if exists arbit_paper_no_truncate on public.arbit_paper;
create trigger arbit_paper_no_truncate before truncate on public.arbit_paper for each statement execute function public.arbit_paper_no_truncate();

-- ================================================================ Kerroinhistoria: kaikki vedonvälittäjät, A-ottelut
-- Yksi rivi = yksi hintajakso: vedonvälittäjän kerroin first_seen_at–last_seen_at. Sama hinta uudelleen -> last_seen_at päivittyy
-- (triggeri, ei uutta riviä). Viimeisin havaittu kerroin = viimeinen jakso ennen alkua; last_seen_at kertoo, kuinka lähellä alkua hinta nähtiin.
create table if not exists public.arbit_paper_odds (
  id bigserial primary key,
  event_key text not null,                       -- sama kuin arbit_paper.event_key (päivä|koti|vieras)
  commence_time timestamptz not null,
  oa_event_id text, sport_key text,
  book_key text not null, book_title text,
  source text not null,                          -- oa = The Odds API; kambi, veikkaus, smarkets, matchbook = suora haku
  market text not null, line numeric, selection_role text not null,
  odds numeric not null check (odds > 1),
  api_last_update timestamptz,                   -- lähteen ilmoittama päivitysaika
  first_seen_at timestamptz not null,            -- havaintohetki (The Odds API: todellinen hakuhetki)
  last_seen_at timestamptz not null,
  in_user_books boolean,                         -- käyttäjän vedonvälittäjä? (API:ssa näkyminen ei tarkoita saatavuutta)
  inserted_at timestamptz not null default now(),
  constraint arbit_paper_odds_before_start check (first_seen_at < commence_time and last_seen_at < commence_time and first_seen_at <= last_seen_at)
);
create index if not exists arbit_paper_odds_key on public.arbit_paper_odds (event_key, book_key, market, line, selection_role, last_seen_at desc);
create index if not exists arbit_paper_odds_oa on public.arbit_paper_odds (oa_event_id, last_seen_at desc);
alter table public.arbit_paper_odds enable row level security;

create or replace function public.arbit_paper_odds_guard() returns trigger language plpgsql as $$
declare p arbit_paper_odds;
begin
  if tg_op = 'DELETE' then raise exception 'arbit_paper_odds: rivejä ei poisteta'; end if;
  if tg_op = 'INSERT' then
    if new.last_seen_at > now() + interval '5 minutes' then raise exception 'arbit_paper_odds: havaintoaika tulevaisuudessa'; end if;
    select * into p from arbit_paper_odds where event_key = new.event_key and book_key = new.book_key and market = new.market
      and line is not distinct from new.line and selection_role = new.selection_role order by last_seen_at desc limit 1;
    if p.id is not null and new.first_seen_at <= p.last_seen_at then
      return null;                               -- vanha tai sama havainto (esim. välimuistista): ei uutta tietoa
    end if;
    if p.id is not null and p.odds = new.odds then
      update arbit_paper_odds set last_seen_at = new.last_seen_at, api_last_update = coalesce(new.api_last_update, api_last_update) where id = p.id;
      return null;                               -- sama hinta: jakso jatkuu
    end if;
    return new;
  end if;
  if (new.event_key, new.commence_time, new.oa_event_id, new.sport_key, new.book_key, new.book_title, new.source, new.market, new.line,
      new.selection_role, new.odds, new.first_seen_at, new.in_user_books, new.inserted_at)
     is distinct from (old.event_key, old.commence_time, old.oa_event_id, old.sport_key, old.book_key, old.book_title, old.source, old.market, old.line,
      old.selection_role, old.odds, old.first_seen_at, old.in_user_books, old.inserted_at)
     or new.last_seen_at < old.last_seen_at then
    raise exception 'arbit_paper_odds: vain viimeisen havaintoajan voi siirtää eteenpäin';
  end if;
  return new;
end $$;
drop trigger if exists arbit_paper_odds_guard on public.arbit_paper_odds;
create trigger arbit_paper_odds_guard before insert or update or delete on public.arbit_paper_odds for each row execute function public.arbit_paper_odds_guard();
drop trigger if exists arbit_paper_odds_no_truncate on public.arbit_paper_odds;
create trigger arbit_paper_odds_no_truncate before truncate on public.arbit_paper_odds for each statement execute function public.arbit_paper_no_truncate();

-- ================================================================ The Odds API -kulutus (kuukausiseuranta)
create table if not exists public.arbit_oa_usage (
  id bigserial primary key,
  at timestamptz not null,
  caller text not null,                          -- haku (taustahaku) | valvonta (paper_watch)
  sport_key text, markets text, phase text,      -- phase: >24h, 6-24h, <6h, A1-6h, A<1h
  n_events int, cost int,                        -- cost = x-requests-last (0 = välimuistista); null = ei tiedossa
  remaining int, fresh boolean, via text, level int
);
create index if not exists arbit_oa_usage_at on public.arbit_oa_usage (at desc);
alter table public.arbit_oa_usage enable row level security;
create or replace function public.arbit_oa_usage_guard() returns trigger language plpgsql as $$
begin raise exception 'arbit_oa_usage: kirjauksia ei muuteta eikä poisteta'; end $$;
drop trigger if exists arbit_oa_usage_guard on public.arbit_oa_usage;
create trigger arbit_oa_usage_guard before update or delete on public.arbit_oa_usage for each row execute function public.arbit_oa_usage_guard();

-- Hallintanäkymä: vain ylläpitäjä. Palauttaa kaikki rivit; tilastot lasketaan sovelluksessa.
create or replace function public.arbit_paper_list(p_token text)
returns json language plpgsql security definer set search_path = public as $$
declare u arbit_users;
begin
  select * into u from arbit_users where token = p_token;
  if u.id is null or not u.is_admin then raise exception 'Vain ylläpitäjä'; end if;
  return (select coalesce(json_agg(row_to_json(x) order by x.commence_time desc), '[]'::json) from (
    select id, home, away, league, sport_key, commence_time, market, line, selection, selection_role, book_key, book_title, odds, odds_eff,
           logged_at, inserted_at, p, p_low, p_high, p_market, fair_odds, ev, ev_low, coverage, engine_version, app_commit, available, availability,
           n_api_books, best_api_odds, best_api_book, best_user_odds, best_user_odds_eff, best_user_book, books, oa_event_id,
           close_odds, close_odds_eff, close_seen_at, close_user_odds, close_user_odds_eff, close_user_seen_at, close_fair_odds, close_fair_seen_at,
           (select count(*) from arbit_paper_odds h where h.event_key = arbit_paper.event_key and h.market = arbit_paper.market) as n_hist,
           result, result_score, result_source, result_note, settled_at
    from arbit_paper) x);
end $$;
revoke all on function public.arbit_paper_list(text) from public;
grant execute on function public.arbit_paper_list(text) to anon;

-- Kulutus: vain ylläpitäjä. Päivä × kutsuja × vaihe -yhteenveto 40 vrk + viimeisin saldo.
create or replace function public.arbit_oa_usage_list(p_token text)
returns json language plpgsql security definer set search_path = public as $$
declare u arbit_users;
begin
  select * into u from arbit_users where token = p_token;
  if u.id is null or not u.is_admin then raise exception 'Vain ylläpitäjä'; end if;
  return json_build_object(
    'days', (select coalesce(json_agg(row_to_json(x) order by x.day), '[]'::json) from (
      select (at at time zone 'UTC')::date as day, caller, phase, count(*) as calls, sum(coalesce(cost, 0)) as cost,
             count(*) filter (where cost is null) as unknown_cost, min(remaining) as min_remaining
      from arbit_oa_usage where at > now() - interval '40 days' group by 1, 2, 3) x),
    'last', (select row_to_json(l) from (select at, remaining from arbit_oa_usage where remaining is not null order by at desc limit 1) l));
end $$;
revoke all on function public.arbit_oa_usage_list(text) from public;
grant execute on function public.arbit_oa_usage_list(text) to anon;
