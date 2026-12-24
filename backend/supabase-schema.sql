-- Mentora Ex backend schema (Supabase Postgres)
-- A appliquer dans Supabase SQL Editor, projet dedie Mentora (pas melanger NEXORA si possible).
-- Auth: Supabase Auth (email/password + Discord OAuth). RLS partout.

create extension if not exists pgcrypto;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null unique,
  pseudo text,
  plan text not null default 'gratuit' check (plan in ('gratuit','p999','p2999','p4999','patron')),
  plan_until timestamptz,
  ex_modes text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.conversations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  title text not null default 'Conversation',
  messages jsonb not null default '[]',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.projects (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  kind text not null check (kind in ('site','roblox','discord-plan','discord-bot','code','document')),
  title text not null,
  content text not null default '',
  versions jsonb not null default '[]',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.usage (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  percent_used numeric not null default 0,
  cycle_start timestamptz not null default now(),
  reset_at timestamptz not null default now() + interval '8 days',
  intensive boolean not null default false,
  updated_at timestamptz not null default now()
);

create table if not exists public.payments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  provider text not null check (provider in ('paypal','revolut','stripe')),
  plan text not null,
  amount_eur numeric not null,
  status text not null default 'en_attente' check (status in ('en_attente','confirme','refuse','rembourse')),
  provider_ref text,
  created_at timestamptz not null default now()
);

alter table public.profiles enable row level security;
alter table public.conversations enable row level security;
alter table public.projects enable row level security;
alter table public.usage enable row level security;
alter table public.payments enable row level security;

create policy "own profile read" on public.profiles for select using (auth.uid() = id);
create policy "own profile update" on public.profiles for update using (auth.uid() = id) with check (auth.uid() = id);
create policy "own conversations" on public.conversations for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "own projects" on public.projects for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "own usage read" on public.usage for select using (auth.uid() = user_id);
create policy "own payments read" on public.payments for select using (auth.uid() = user_id);
-- Ecritures usage/paiements/plan: service role uniquement (Worker), jamais le navigateur.

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email) values (new.id, new.email)
  on conflict (id) do nothing;
  insert into public.usage (user_id) values (new.id) on conflict do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- Durcissement v104 : un utilisateur ne peut modifier que pseudo et ex_modes.
-- Le plan, plan_until et l'e-mail ne sont modifiables que côté serveur.
revoke update on public.profiles from authenticated;
grant update (pseudo, ex_modes) on public.profiles to authenticated;

-- v106 Patron admin serveur (a appliquer SQL Editor) : seul l'e-mail Patron.
create or replace function public.is_patron()
returns boolean language sql stable as $$
  select coalesce((auth.jwt() ->> 'email') = 'isaac.201294dz@gmail.com', false)
$$;
create or replace function public.patron_stats()
returns jsonb language plpgsql security definer set search_path=public as $$
declare r jsonb;
begin
  if not public.is_patron() then raise exception 'patron only'; end if;
  select jsonb_build_object(
    'users',(select count(*) from profiles),
    'projects',(select count(*) from projects where kind<>'document'),
    'conversations',(select count(*) from conversations),
    'plans',(select coalesce(jsonb_object_agg(plan,n),'{}'::jsonb) from (select plan,count(*) n from profiles group by plan) x),
    'payments_confirmed_eur',(select coalesce(sum(amount_eur),0) from payments where status='confirme')
  ) into r; return r;
end $$;
create or replace function public.patron_set_plan(target_email text,new_plan text,until_ts timestamptz default null)
returns void language plpgsql security definer set search_path=public as $$
begin
  if not public.is_patron() then raise exception 'patron only'; end if;
  if new_plan not in ('gratuit','p999','p2999','p4999') then raise exception 'bad plan'; end if;
  update profiles set plan=new_plan,plan_until=until_ts,updated_at=now() where email=lower(target_email);
  if not found then raise exception 'user not found'; end if;
end $$;
revoke all on function public.patron_stats() from public;
revoke all on function public.patron_set_plan(text,text,timestamptz) from public;
grant execute on function public.patron_stats() to authenticated;
grant execute on function public.patron_set_plan(text,text,timestamptz) to authenticated;
-- Projets independants v106 : une ligne projects par projet, meta pinned/archived/memory/history dans versions.__mentora_meta.
