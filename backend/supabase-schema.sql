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
