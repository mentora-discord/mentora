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

-- v111 collaboration projets : invitation par e-mail, acces RPC uniquement.
create table if not exists public.project_collaborators (
  project_id uuid not null references public.projects(id) on delete cascade,
  email text not null,
  role text not null default 'editor' check (role in ('editor','viewer')),
  invited_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (project_id, email)
);
alter table public.project_collaborators enable row level security;
-- Aucune policy directe : tout passe par les RPC security definer ci-dessous.

create or replace function public.invite_to_project(p_project uuid, p_email text)
returns void language plpgsql security definer set search_path=public as $$
begin
  if auth.uid() is null then raise exception 'auth required'; end if;
  if not exists (select 1 from projects where id=p_project and user_id=auth.uid()) then
    raise exception 'owner only';
  end if;
  insert into project_collaborators(project_id,email,invited_by)
  values (p_project, lower(trim(p_email)), auth.uid())
  on conflict (project_id,email) do nothing;
end $$;

create or replace function public.list_shared_projects()
returns jsonb language plpgsql security definer set search_path=public as $$
declare r jsonb;
begin
  if auth.uid() is null then raise exception 'auth required'; end if;
  select coalesce(jsonb_agg(to_jsonb(x) order by x.updated_at desc),'[]'::jsonb) into r from (
    select p.id,p.kind,p.title,p.content,p.versions,p.created_at,p.updated_at,pr.email as owner_email
    from projects p
    join project_collaborators c on c.project_id=p.id
    left join profiles pr on pr.id=p.user_id
    where c.email=lower(coalesce(auth.jwt()->>'email','')) and p.user_id<>auth.uid()
    order by p.updated_at desc limit 100
  ) x;
  return r;
end $$;

create or replace function public.update_shared_project(p_project uuid, p_title text, p_content text, p_versions jsonb)
returns void language plpgsql security definer set search_path=public as $$
begin
  if auth.uid() is null then raise exception 'auth required'; end if;
  if not exists (
    select 1 from projects p where p.id=p_project and (
      p.user_id=auth.uid() or exists (
        select 1 from project_collaborators c
        where c.project_id=p.id and c.email=lower(coalesce(auth.jwt()->>'email','')) and c.role='editor'
      )
    )
  ) then raise exception 'not allowed'; end if;
  update projects set title=left(p_title,200), content=left(p_content,500000),
    versions=coalesce(p_versions,'[]'::jsonb), updated_at=now()
  where id=p_project;
end $$;

revoke all on function public.invite_to_project(uuid,text) from public;
revoke all on function public.list_shared_projects() from public;
revoke all on function public.update_shared_project(uuid,text,text,jsonb) from public;
grant execute on function public.invite_to_project(uuid,text) to authenticated;
grant execute on function public.list_shared_projects() to authenticated;
grant execute on function public.update_shared_project(uuid,text,text,jsonb) to authenticated;

-- v131 Patron : inscrits + recherche conversations, Patron seul.
create or replace function public.patron_users(search text default '')
returns jsonb language plpgsql security definer set search_path=public as $$
declare r jsonb;
begin
  if not public.is_patron() then raise exception 'patron only'; end if;
  select coalesce(jsonb_agg(x order by x.created_at desc),'[]'::jsonb) into r from (
    select id,email,pseudo,plan,plan_until,created_at
    from profiles
    where coalesce(trim(search),'')=''
       or email ilike '%'||trim(search)||'%'
       or coalesce(pseudo,'') ilike '%'||trim(search)||'%'
    order by created_at desc
    limit 100
  ) x;
  return r;
end $$;
create or replace function public.patron_user_conversations(target_email text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare r jsonb;
begin
  if not public.is_patron() then raise exception 'patron only'; end if;
  select coalesce(jsonb_agg(x order by x.updated_at desc),'[]'::jsonb) into r from (
    select c.id,c.title,c.messages,c.created_at,c.updated_at
    from conversations c
    join profiles p on p.id=c.user_id
    where p.email=lower(trim(target_email))
    order by c.updated_at desc
    limit 60
  ) x;
  return r;
end $$;
revoke all on function public.patron_users(text) from public;
revoke all on function public.patron_user_conversations(text) from public;
grant execute on function public.patron_users(text) to authenticated;
grant execute on function public.patron_user_conversations(text) to authenticated;
revoke all on function public.patron_users(text) from anon;
revoke all on function public.patron_user_conversations(text) from anon;

-- =====================================================================
-- v2.2.0 Dashboard Discord vague 1 (a appliquer dans Supabase SQL Editor :
-- coller UNIQUEMENT ce bloc, a partir de cette ligne).
-- Une ligne par serveur Discord ou MENTORA est present. Le bot enregistre
-- les metadonnees via le Worker, le proprietaire relie le serveur a son
-- compte Mentora avec un code de claim a usage unique (hash SHA-256
-- seulement, jamais le code en clair), puis regle la config au dashboard.
-- RLS active SANS aucune policy directe : anon/authenticated ne peuvent
-- rien lire ni ecrire, seul le Worker (service_role) accede a la table.
-- =====================================================================
create table if not exists public.discord_guild_configs (
  guild_id text primary key check (guild_id ~ '^[0-9]{5,25}$'),
  owner_user_id uuid references public.profiles(id) on delete set null,
  guild_name text not null default '',
  owner_discord_id text check (owner_discord_id is null or owner_discord_id ~ '^[0-9]{5,25}$'),
  channels jsonb not null default '[]'::jsonb,
  roles jsonb not null default '[]'::jsonb,
  member_count int not null default 0 check (member_count >= 0),
  config jsonb not null default '{}'::jsonb,
  claim_code_hash text,
  claim_expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists discord_guild_configs_owner_idx
  on public.discord_guild_configs (owner_user_id);
alter table public.discord_guild_configs enable row level security;
-- Aucune policy : acces direct navigateur interdit, Worker service_role seul.
revoke all on public.discord_guild_configs from anon, authenticated;
