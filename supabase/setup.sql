-- Arbit: käyttäjät, kutsukoodit ja ilmoitustilaukset (Supabase → SQL Editor → New query → liitä → Run)
-- Taulut on suljettu suoralta käytöltä (RLS päällä, ei sääntöjä). Sovellus käyttää vain alla olevia
-- funktioita, jotka tarkistavat kutsukoodin tai käyttäjän tunnisteen. Taustahaku lukee tilaukset service-avaimella.

create extension if not exists pgcrypto;

create table if not exists public.users (
  id uuid primary key default gen_random_uuid(),
  token text unique not null default encode(gen_random_bytes(24), 'hex'),
  name text not null default '',
  is_admin boolean not null default false,
  prefs jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  last_seen timestamptz not null default now()
);
create table if not exists public.invites (
  code text primary key,
  admin boolean not null default false,
  max_uses int not null default 1,
  uses int not null default 0,
  created_by uuid references public.users(id) on delete set null,
  created_at timestamptz not null default now(),
  expires_at timestamptz default now() + interval '14 days'
);
create table if not exists public.push_subs (
  endpoint text primary key,
  user_id uuid not null references public.users(id) on delete cascade,
  sub jsonb not null,
  ua text,
  updated_at timestamptz not null default now()
);
alter table public.users enable row level security;
alter table public.invites enable row level security;
alter table public.push_subs enable row level security;

-- Liittyminen kutsukoodilla -> palauttaa henkilökohtaisen tunnisteen
create or replace function public.join_with_code(p_code text, p_name text)
returns json language plpgsql security definer set search_path = public as $$
declare inv invites; u users;
begin
  select * into inv from invites where upper(code) = upper(trim(p_code)) for update;
  if inv.code is null or inv.uses >= inv.max_uses or (inv.expires_at is not null and inv.expires_at < now()) then
    raise exception 'Kutsukoodi ei kelpaa';
  end if;
  update invites set uses = uses + 1 where code = inv.code;
  insert into users(name, is_admin) values (left(coalesce(nullif(trim(p_name), ''), 'Käyttäjä'), 40), inv.admin) returning * into u;
  return json_build_object('token', u.token, 'name', u.name, 'is_admin', u.is_admin);
end $$;

create or replace function public.me(p_token text)
returns json language plpgsql security definer set search_path = public as $$
declare u users;
begin
  update users set last_seen = now() where token = p_token returning * into u;
  if u.id is null then raise exception 'Tunniste ei kelpaa'; end if;
  return json_build_object('name', u.name, 'is_admin', u.is_admin, 'prefs', u.prefs);
end $$;

create or replace function public.save_prefs(p_token text, p_prefs jsonb)
returns void language sql security definer set search_path = public as $$
  update users set prefs = coalesce(p_prefs, '{}'::jsonb) where token = p_token;
$$;

create or replace function public.save_sub(p_token text, p_sub jsonb, p_ua text)
returns void language plpgsql security definer set search_path = public as $$
declare uid uuid;
begin
  select id into uid from users where token = p_token;
  if uid is null then raise exception 'Tunniste ei kelpaa'; end if;
  if p_sub->>'endpoint' is null then raise exception 'Tilaus puuttuu'; end if;
  insert into push_subs(endpoint, user_id, sub, ua) values (p_sub->>'endpoint', uid, p_sub, left(p_ua, 200))
  on conflict (endpoint) do update set user_id = excluded.user_id, sub = excluded.sub, ua = excluded.ua, updated_at = now();
end $$;

create or replace function public.create_invite(p_token text, p_uses int)
returns text language plpgsql security definer set search_path = public as $$
declare u users; c text;
begin
  select * into u from users where token = p_token;
  if u.id is null or not u.is_admin then raise exception 'Vain ylläpitäjä voi luoda kutsuja'; end if;
  c := upper(substr(encode(gen_random_bytes(6), 'hex'), 1, 8));
  insert into invites(code, max_uses, created_by) values (c, greatest(1, least(coalesce(p_uses, 1), 20)), u.id);
  return c;
end $$;

create or replace function public.members(p_token text)
returns json language plpgsql security definer set search_path = public as $$
declare u users;
begin
  select * into u from users where token = p_token;
  if u.id is null or not u.is_admin then raise exception 'Vain ylläpitäjä'; end if;
  return (select coalesce(json_agg(json_build_object('name', name, 'admin', is_admin, 'last_seen', last_seen,
          'devices', (select count(*) from push_subs s where s.user_id = users.id)) order by created_at), '[]'::json) from users);
end $$;

revoke all on function public.join_with_code, public.me, public.save_prefs, public.save_sub, public.create_invite, public.members from public;
grant execute on function public.join_with_code(text, text), public.me(text), public.save_prefs(text, jsonb),
  public.save_sub(text, jsonb, text), public.create_invite(text, int), public.members(text) to anon;

-- Ensimmäinen kutsukoodi (sinulle, ylläpitäjäksi). Koodi näkyy tuloksessa alla.
insert into invites(code, admin, max_uses, expires_at)
select 'ADMIN-' || upper(substr(encode(gen_random_bytes(4), 'hex'), 1, 6)), true, 1, now() + interval '30 days'
where not exists (select 1 from invites where admin);
select code as "Sinun ylläpitäjän kutsukoodisi" from invites where admin order by created_at desc limit 1;
