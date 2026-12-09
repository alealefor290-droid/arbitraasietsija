-- Arbit: Paper tracking – A-luokan ehdotusten pysyvä seuranta ilman oikeita panoksia.
-- Aja Supabase → SQL Editor → New query → liitä → Run (setup.sql pitää olla ajettu ensin). Voi ajaa uudelleen.
--
-- Periaatteet (tietokanta valvoo, ei vain sovellus):
--   * Ennusteen tiedot ovat muuttumattomia lisäyksen jälkeen. Rivejä ei voi poistaa.
--   * Ehdotus hyväksytään vain, jos se on tallennettu ENNEN ottelun alkua (logged_at < commence_time).
--   * Sama ottelu + markkina + linja + valinta tallentuu vain kerran (uniq_key).
--   * Loppukerroin päivittyy vain ennen ottelun alkua; tulos asetetaan vain kerran ja vasta alun jälkeen.
--   * Puuttuva tulos = 'missing' (ei voitto, ei mitätöity veto), puuttuva loppukerroin = null. Kumpikaan ei ole onnistunut havainto.
-- Taustahaku kirjoittaa service-avaimella. Sovellus lukee vain ylläpitäjän funktiolla arbit_paper_list.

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
  -- loppukerroin samalta vedonvälittäjältä ja samalta markkinalta (viimeinen havainto ennen alkua)
  close_odds numeric, close_odds_eff numeric,
  close_seen_at timestamptz,
  close_fair_odds numeric,                       -- terävä marginaaliton hinta samalla hetkellä (jos saatavilla)
  -- tulos
  result text check (result in ('won', 'lost', 'void', 'missing')),
  result_score text, result_source text, result_note text,
  settled_at timestamptz,
  constraint arbit_paper_before_start check (logged_at < commence_time),
  constraint arbit_paper_close_before_start check (close_seen_at is null or close_seen_at < commence_time)
);
create index if not exists arbit_paper_commence on public.arbit_paper (commence_time);
create index if not exists arbit_paper_open on public.arbit_paper (result) where result is null;
alter table public.arbit_paper enable row level security;

-- Muuttumattomuus: ennustesarakkeet lukittu, loppukerroin vain ennen alkua, tulos vain kerran ja vasta alun jälkeen
create or replace function public.arbit_paper_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'arbit_paper: rivejä ei poisteta'; end if;
  if tg_op = 'INSERT' then
    if new.logged_at > now() + interval '5 minutes' then raise exception 'arbit_paper: havaintoaika tulevaisuudessa'; end if;
    if new.result is not null or new.close_odds is not null then raise exception 'arbit_paper: tulos ja loppukerroin lisätään vasta myöhemmin'; end if;
    return new;
  end if;
  if (new.uniq_key, new.event_key, new.source_event_id, new.sport_key, new.league, new.home, new.away, new.commence_time, new.market, new.line,
      new.selection, new.selection_role, new.book_key, new.book_title, new.odds, new.odds_eff, new.odds_updated_at, new.logged_at, new.inserted_at,
      new.cls, new.p, new.p_low, new.p_high, new.p_market, new.p_model, new.fair_odds, new.ev, new.ev_low, new.coverage, new.n_books, new.sharp_ref,
      new.probs, new.engine_version, new.app_commit, new.available, new.availability)
     is distinct from
     (old.uniq_key, old.event_key, old.source_event_id, old.sport_key, old.league, old.home, old.away, old.commence_time, old.market, old.line,
      old.selection, old.selection_role, old.book_key, old.book_title, old.odds, old.odds_eff, old.odds_updated_at, old.logged_at, old.inserted_at,
      old.cls, old.p, old.p_low, old.p_high, old.p_market, old.p_model, old.fair_odds, old.ev, old.ev_low, old.coverage, old.n_books, old.sharp_ref,
      old.probs, old.engine_version, old.app_commit, old.available, old.availability) then
    raise exception 'arbit_paper: tallennettua ennustetta ei voi muuttaa';
  end if;
  if (new.close_odds, new.close_odds_eff, new.close_seen_at, new.close_fair_odds) is distinct from (old.close_odds, old.close_odds_eff, old.close_seen_at, old.close_fair_odds)
     and (now() >= old.commence_time or new.close_seen_at is null or new.close_seen_at < coalesce(old.close_seen_at, '-infinity')) then
    raise exception 'arbit_paper: loppukerrointa voi päivittää vain uudemmalla havainnolla ennen ottelun alkua';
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
begin raise exception 'arbit_paper: tyhjennys estetty'; end $$;
drop trigger if exists arbit_paper_no_truncate on public.arbit_paper;
create trigger arbit_paper_no_truncate before truncate on public.arbit_paper for each statement execute function public.arbit_paper_no_truncate();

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
           close_odds, close_odds_eff, close_seen_at, close_fair_odds, result, result_score, result_source, result_note, settled_at
    from arbit_paper) x);
end $$;
revoke all on function public.arbit_paper_list(text) from public;
grant execute on function public.arbit_paper_list(text) to anon;
