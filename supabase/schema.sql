-- =========================================================================
-- Eternity Arcana IA — Schema Oficial PostgreSQL / Supabase
-- Tabelas protegidas com RLS (acesso server-side exclusivo via sb_secret / service_role)
-- =========================================================================

create table if not exists public.ea_users (
  id text primary key,
  name text not null,
  email text unique not null,
  business_name text not null default '',
  password_hash text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.ea_workspaces (
  user_id text primary key references public.ea_users(id) on delete cascade,
  workspace_id text not null,
  bot_paused boolean not null default false,
  ignored_phones jsonb not null default '[]'::jsonb,
  subscription jsonb not null default '{"plan":"free_trial","status":"inactive","priceBrl":39.90}'::jsonb,
  business jsonb not null default '{}'::jsonb,
  whatsapp jsonb not null default '{}'::jsonb,
  automations jsonb not null default '{}'::jsonb,
  n8n jsonb not null default '{}'::jsonb,
  api_keys jsonb not null default '{}'::jsonb,
  stats jsonb not null default '{}'::jsonb,
  activity_logs jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.ea_products (
  id text primary key,
  user_id text not null references public.ea_users(id) on delete cascade,
  name text not null,
  category text not null default 'Produto',
  price text not null default '',
  pix_price text not null default '',
  availability text not null default 'disponivel',
  description text not null default '',
  checkout_url text not null default '',
  image_url text not null default '',
  active boolean not null default true,
  interest_count integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_ea_products_user on public.ea_products(user_id);

create table if not exists public.ea_clients (
  id text primary key,
  user_id text not null references public.ea_users(id) on delete cascade,
  code text not null default '',
  names jsonb not null default '[]'::jsonb,
  phones jsonb not null default '[]'::jsonb,
  cpf_cnpj text not null default '',
  address text not null default '',
  city text not null default '',
  category text not null default '',
  email text not null default '',
  notes text not null default '',
  items jsonb not null default '[]'::jsonb,
  total_spent numeric(12,2) not null default 0,
  debt_balance numeric(12,2) not null default 0,
  debt_history jsonb not null default '[]'::jsonb,
  coupons jsonb not null default '[]'::jsonb,
  convenio_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_ea_clients_user on public.ea_clients(user_id);
create index if not exists idx_ea_clients_user_debt on public.ea_clients(user_id) where debt_balance > 0;

create table if not exists public.ea_suppliers (
  id text primary key,
  user_id text not null references public.ea_users(id) on delete cascade,
  name text not null,
  contact_name text not null default '',
  phone text not null default '',
  cnpj text not null default '',
  category text not null default 'Fornecedor',
  products_supplied text not null default '',
  payment_terms text not null default '',
  notes text not null default '',
  document_image_url text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_ea_suppliers_user on public.ea_suppliers(user_id);

create table if not exists public.ea_wa_contacts (
  id text primary key,
  user_id text not null references public.ea_users(id) on delete cascade,
  jid text not null default '',
  phone text not null default '',
  name text not null default '',
  notify text not null default '',
  avatar_url text not null default '',
  updated_at timestamptz not null default now()
);
create index if not exists idx_ea_wa_contacts_user on public.ea_wa_contacts(user_id);

create table if not exists public.ea_conversations (
  id text primary key,
  user_id text not null references public.ea_users(id) on delete cascade,
  jid text not null default '',
  customer_name text not null default '',
  customer_phone text not null default '',
  avatar_url text not null default '',
  lead_status text not null default 'novo',
  lead_summary text not null default '',
  crm jsonb not null default '{}'::jsonb,
  ai_paused boolean not null default false,
  unread_count integer not null default 0,
  messages jsonb not null default '[]'::jsonb,
  last_message_at timestamptz not null default now()
);
create index if not exists idx_ea_conversations_user on public.ea_conversations(user_id);
create index if not exists idx_ea_conversations_last_msg on public.ea_conversations(user_id, last_message_at desc);

create table if not exists public.ea_appointments (
  id text primary key,
  user_id text not null references public.ea_users(id) on delete cascade,
  customer_name text not null,
  customer_phone text not null default '',
  service text not null default 'Atendimento',
  date text not null default '',
  time text not null default '',
  status text not null default 'confirmado',
  reminder_sent boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists idx_ea_appointments_user on public.ea_appointments(user_id);

create table if not exists public.ea_orders (
  id text primary key,
  user_id text not null references public.ea_users(id) on delete cascade,
  order_number integer not null default 1,
  customer_name text not null default 'Cliente',
  customer_phone text not null default '',
  convenio_client_name text not null default '',
  convenio_client_id text not null default '',
  items jsonb not null default '[]'::jsonb,
  total numeric(12,2) not null default 0,
  payment_method text not null default 'A combinar',
  delivery_address text not null default '',
  notes text not null default '',
  status text not null default 'novo',
  source text not null default 'whatsapp_ia',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_ea_orders_user on public.ea_orders(user_id);
create index if not exists idx_ea_orders_user_status on public.ea_orders(user_id, status);

-- Migrações idempotentes para bancos já existentes em produção
alter table public.ea_clients add column if not exists convenio_active boolean not null default true;
alter table public.ea_orders add column if not exists convenio_client_name text not null default '';
alter table public.ea_orders add column if not exists convenio_client_id text not null default '';

create table if not exists public.ea_recoveries (
  id text primary key,
  user_id text not null references public.ea_users(id) on delete cascade,
  customer_name text not null,
  customer_phone text not null default '',
  product text not null default '',
  value text not null default '',
  checkout_url text not null default '',
  platform text not null default '',
  status text not null default 'agendado',
  delivery_mode text not null default '',
  scheduled_for timestamptz,
  sent_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists idx_ea_recoveries_user on public.ea_recoveries(user_id);

-- Row Level Security (RLS) obrigatório em todas as tabelas do schema public
-- Como o app usa autenticação própria no servidor Express com chave secreta (sb_secret),
-- bloqueamos totalmente anon/authenticated e liberamos somente service_role (backend).
alter table public.ea_users enable row level security;
alter table public.ea_workspaces enable row level security;
alter table public.ea_products enable row level security;
alter table public.ea_clients enable row level security;
alter table public.ea_suppliers enable row level security;
alter table public.ea_wa_contacts enable row level security;
alter table public.ea_conversations enable row level security;
alter table public.ea_appointments enable row level security;
alter table public.ea_orders enable row level security;
alter table public.ea_recoveries enable row level security;

revoke all on table
  public.ea_users,
  public.ea_workspaces,
  public.ea_products,
  public.ea_clients,
  public.ea_suppliers,
  public.ea_wa_contacts,
  public.ea_conversations,
  public.ea_appointments,
  public.ea_orders,
  public.ea_recoveries
from anon, authenticated;

grant all on table
  public.ea_users,
  public.ea_workspaces,
  public.ea_products,
  public.ea_clients,
  public.ea_suppliers,
  public.ea_wa_contacts,
  public.ea_conversations,
  public.ea_appointments,
  public.ea_orders,
  public.ea_recoveries
to service_role;
