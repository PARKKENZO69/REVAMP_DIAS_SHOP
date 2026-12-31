-- Revamp Dias Shop (TopUp v12) — ONE total setup SQL (all old + new features).
-- Safe to re-run; never wipes data or overwrites admin settings.
create extension if not exists pgcrypto;

create table if not exists public.profiles(
  id uuid primary key references auth.users(id) on delete cascade,
  email text, phone text not null default '',
  wallet_balance numeric(12,2) not null default 0 check(wallet_balance>=0),
  is_admin boolean not null default false,
  banned boolean not null default false,
  full_name text not null default '',
  created_at timestamptz not null default now());
create table if not exists public.settings(
  key text primary key, value jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now());
create table if not exists public.orders(
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles(id) on delete set null,
  customer_name text not null default '', phone text not null,
  category_id text not null, category_name text not null default '',
  offer_id text not null, offer_name text not null default '',
  fields jsonb not null default '{}'::jsonb, quantity int not null default 1 check(quantity between 1 and 10),
  price_usd numeric(12,4) not null default 0, amount_bdt numeric(12,2) not null check(amount_bdt>=0),
  payment_method text not null check(payment_method in('wallet','bkash','nagad','rocket','upay','zinipay')),
  payment_state text not null default 'payment_pending'
    check(payment_state in('payment_pending','wallet_paid','manual_approved','gateway_paid','rejected','refunded')),
  status text not null default 'pending_payment'
    check(status in('pending_payment','processing','completed','failed','refunded','rejected')),
  trxid text unique, sender_number text not null default '',
  group_id uuid, coupon_code text, discount_bdt numeric(12,2) not null default 0,
  api_order_id text, api_status text not null default '', api_response jsonb,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create table if not exists public.wallet_requests(
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  amount numeric(12,2) not null check(amount>0),
  method text not null check(method in('bkash','nagad','rocket','upay','zinipay')),
  trxid text not null unique, sender_number text not null,
  status text not null default 'pending' check(status in('pending','approved','rejected')),
  created_at timestamptz not null default now(), reviewed_at timestamptz);
create index if not exists orders_user_idx on public.orders(user_id,created_at desc);
create index if not exists orders_status_idx on public.orders(status,created_at desc);
create index if not exists wallet_req_status_idx on public.wallet_requests(status,created_at desc);

-- Seed settings once (re-running never overwrites admin changes).
insert into public.settings(key,value) values('shop', jsonb_build_object(
  'shop_name','Revamp Dias Shop','logo_url','','banner_images','[]'::jsonb,
  'notice','Welcome to Revamp Dias Shop — fast & safe game top-up!',
  'bkash_number','','nagad_number','','rocket_number','','upay_number','',
  'whatsapp','','facebook','','discount_percent',0,
  'page_about','','page_terms','','page_privacy','',
  'usd_rate',1,'markup_percent',5,'min_order',10,'max_order',50000,'game_banner_url','',
  'hidden_categories','[]'::jsonb,'price_overrides','{}'::jsonb,'zinipay_enabled',true,'coupons_enabled',true))
on conflict(key) do nothing;
-- Existing installs: add new setting keys without overwriting admin values.
update public.settings set value=jsonb_build_object(
  'rocket_number','','upay_number','','discount_percent',0,
  'page_about','','page_terms','','page_privacy','',
  'min_order',10,'max_order',50000,'game_banner_url','') || value
where key='shop';
-- One-time price fix (v3): AjkerAPI "price_usd" is ALREADY in BDT (verified:
-- 1084 ML diamonds = 2127.79), so the old seeded rate 120 made prices ~120x.
-- Only rows still on that old seed are corrected; admin-set rates stay untouched.
update public.settings
set value=value || '{"usd_rate":1,"markup_percent":5}'::jsonb, updated_at=now()
where key='shop' and value ? 'usd_rate' and (value->>'usd_rate')::numeric=120;
-- Existing installs: allow rocket/upay payment methods.
alter table public.orders drop constraint if exists orders_payment_method_check;
alter table public.orders add constraint orders_payment_method_check
  check(payment_method in('wallet','bkash','nagad','rocket','upay'));
alter table public.wallet_requests drop constraint if exists wallet_requests_method_check;
alter table public.wallet_requests add constraint wallet_requests_method_check
  check(method in('bkash','nagad','rocket','upay'));

create table if not exists public.reviews(
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles(id) on delete set null,
  name text not null default 'Gamer',
  rating int not null check(rating between 1 and 5),
  comment text not null check(char_length(comment) between 1 and 600),
  approved boolean not null default true,
  created_at timestamptz not null default now());
create index if not exists reviews_created_idx on public.reviews(created_at desc);
-- Existing installs: v3 columns.
alter table public.profiles add column if not exists banned boolean not null default false;
alter table public.profiles add column if not exists full_name text not null default '';
alter table public.reviews add column if not exists approved boolean not null default true;

-- Auto-create a profile for every new auth user.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path=public as $$
begin
  insert into public.profiles(id,email,full_name) values(new.id,new.email,
    coalesce(new.raw_user_meta_data->>'full_name',new.raw_user_meta_data->>'name',''))
  on conflict(id) do update set email=excluded.email,
    full_name=case when public.profiles.full_name='' then excluded.full_name
                   else public.profiles.full_name end;
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path=public as $$
  select coalesce((select is_admin from public.profiles where id=auth.uid()),false) $$;

alter table public.profiles enable row level security;
alter table public.settings enable row level security;
alter table public.orders enable row level security;
alter table public.wallet_requests enable row level security;

drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles for select
  using(id=auth.uid() or public.is_admin());
drop policy if exists profiles_update_admin on public.profiles;
create policy profiles_update_admin on public.profiles for update
  using(public.is_admin()) with check(public.is_admin());

drop policy if exists settings_select on public.settings;
create policy settings_select on public.settings for select using(true);
drop policy if exists settings_write_admin on public.settings;
create policy settings_write_admin on public.settings for all
  using(public.is_admin()) with check(public.is_admin());

-- Orders are inserted only by the Edge Function (service role) after server-side price check.
drop policy if exists orders_select on public.orders;
create policy orders_select on public.orders for select
  using(user_id=auth.uid() or public.is_admin());
drop policy if exists orders_update_admin on public.orders;
create policy orders_update_admin on public.orders for update
  using(public.is_admin()) with check(public.is_admin());

drop policy if exists wallet_req_select on public.wallet_requests;
create policy wallet_req_select on public.wallet_requests for select
  using(user_id=auth.uid() or public.is_admin());
drop policy if exists wallet_req_insert_own on public.wallet_requests;
create policy wallet_req_insert_own on public.wallet_requests for insert
  with check(user_id=auth.uid() and status='pending'
    and not coalesce((select banned from public.profiles where id=auth.uid()),false));

alter table public.reviews enable row level security;
drop policy if exists reviews_select on public.reviews;
create policy reviews_select on public.reviews for select
  using(approved or user_id=auth.uid() or public.is_admin());
drop policy if exists reviews_insert_own on public.reviews;
create policy reviews_insert_own on public.reviews for insert
  with check(user_id=auth.uid());
drop policy if exists reviews_update_admin on public.reviews;
create policy reviews_update_admin on public.reviews for update
  using(public.is_admin()) with check(public.is_admin());
drop policy if exists reviews_delete_admin on public.reviews;
create policy reviews_delete_admin on public.reviews for delete
  using(public.is_admin());

-- Storage: banner/logo uploads. Public read, admin-only write.
insert into storage.buckets(id,name,public) values('banners','banners',true)
on conflict(id) do update set public=true;
drop policy if exists banners_public_read on storage.objects;
create policy banners_public_read on storage.objects for select
  using(bucket_id='banners');
drop policy if exists banners_admin_insert on storage.objects;
create policy banners_admin_insert on storage.objects for insert
  with check(bucket_id='banners' and public.is_admin());
drop policy if exists banners_admin_update on storage.objects;
create policy banners_admin_update on storage.objects for update
  using(bucket_id='banners' and public.is_admin())
  with check(bucket_id='banners' and public.is_admin());
drop policy if exists banners_admin_delete on storage.objects;
create policy banners_admin_delete on storage.objects for delete
  using(bucket_id='banners' and public.is_admin());

-- RPC: customer updates own phone only.
create or replace function public.update_my_phone(p_phone text) returns void
language plpgsql security definer set search_path=public as $$
begin
  if auth.uid() is null then raise exception 'login required'; end if;
  update public.profiles set phone=left(coalesce(p_phone,''),20) where id=auth.uid();
end $$;

-- RPC: public order tracking — order id AND phone must match.
create or replace function public.track_order(p_id uuid, p_phone text)
returns table(id uuid, category_name text, offer_name text, quantity int,
  amount_bdt numeric, payment_method text, payment_state text, status text,
  api_status text, created_at timestamptz)
language sql stable security definer set search_path=public as $$
  select o.id,o.category_name,o.offer_name,o.quantity,o.amount_bdt,o.payment_method,
         o.payment_state,o.status,o.api_status,o.created_at
  from public.orders o where o.id=p_id and o.phone=trim(p_phone) $$;

-- RPC: admin approves/rejects a wallet top-up request (atomic, adds balance once).
create or replace function public.approve_wallet_topup(p_id uuid) returns void
language plpgsql security definer set search_path=public as $$
declare r public.wallet_requests;
begin
  if not public.is_admin() then raise exception 'admin only'; end if;
  update public.wallet_requests set status='approved',reviewed_at=now()
    where id=p_id and status='pending' returning * into r;
  if r.id is null then raise exception 'request not pending'; end if;
  update public.profiles set wallet_balance=wallet_balance+r.amount where id=r.user_id;
end $$;
create or replace function public.reject_wallet_topup(p_id uuid) returns void
language plpgsql security definer set search_path=public as $$
begin
  if not public.is_admin() then raise exception 'admin only'; end if;
  update public.wallet_requests set status='rejected',reviewed_at=now()
    where id=p_id and status='pending';
  if not found then raise exception 'request not pending'; end if;
end $$;

-- RPCs used ONLY by the Edge Function (service role): atomic wallet deduct / refund.
create or replace function public.deduct_wallet(p_user uuid, p_amount numeric) returns boolean
language plpgsql security definer set search_path=public as $$
begin
  update public.profiles set wallet_balance=wallet_balance-p_amount
    where id=p_user and wallet_balance>=p_amount and not banned;
  return found;
end $$;
create or replace function public.refund_wallet(p_user uuid, p_amount numeric) returns void
language plpgsql security definer set search_path=public as $$
begin
  update public.profiles set wallet_balance=wallet_balance+p_amount where id=p_user;
end $$;
revoke all on function public.deduct_wallet(uuid,numeric) from public,anon,authenticated;
revoke all on function public.refund_wallet(uuid,numeric) from public,anon,authenticated;
grant execute on function public.deduct_wallet(uuid,numeric) to service_role;
grant execute on function public.refund_wallet(uuid,numeric) to service_role;
grant execute on function public.track_order(uuid,text) to anon,authenticated;
grant execute on function public.update_my_phone(text) to authenticated;
grant execute on function public.approve_wallet_topup(uuid) to authenticated;
grant execute on function public.reject_wallet_topup(uuid) to authenticated;

-- RPC: admin adds/cuts a user's wallet money (amount can be negative to cut).
create or replace function public.admin_adjust_wallet(p_user uuid, p_amount numeric)
returns numeric language plpgsql security definer set search_path=public as $$
declare bal numeric;
begin
  if not public.is_admin() then raise exception 'admin only'; end if;
  if p_amount is null or p_amount=0 then raise exception 'amount required'; end if;
  update public.profiles set wallet_balance=wallet_balance+p_amount
    where id=p_user and wallet_balance+p_amount>=0
    returning wallet_balance into bal;
  if bal is null then raise exception 'user not found or balance would go negative'; end if;
  return bal;
end $$;
-- RPC: admin bans/unbans a user (admins cannot be banned).
create or replace function public.admin_set_banned(p_user uuid, p_banned boolean)
returns void language plpgsql security definer set search_path=public as $$
begin
  if not public.is_admin() then raise exception 'admin only'; end if;
  if p_user=auth.uid() then raise exception 'cannot ban yourself'; end if;
  update public.profiles set banned=p_banned where id=p_user and not is_admin;
  if not found then raise exception 'user not found or is admin'; end if;
end $$;
grant execute on function public.admin_adjust_wallet(uuid,numeric) to authenticated;
grant execute on function public.admin_set_banned(uuid,boolean) to authenticated;

-- v4 ZiniPay automatic payment (existing installs; re-runnable, keeps all data).
alter table public.orders add column if not exists gateway_invoice_id text;
alter table public.orders add column if not exists gateway_trxid text;
alter table public.wallet_requests add column if not exists gateway_invoice_id text;
alter table public.wallet_requests alter column trxid drop not null;
alter table public.orders drop constraint if exists orders_payment_method_check;
alter table public.orders add constraint orders_payment_method_check
  check(payment_method in('wallet','bkash','nagad','rocket','upay','zinipay'));
alter table public.orders drop constraint if exists orders_payment_state_check;
alter table public.orders add constraint orders_payment_state_check
  check(payment_state in('payment_pending','wallet_paid','manual_approved','gateway_paid','rejected','refunded'));
alter table public.wallet_requests drop constraint if exists wallet_requests_method_check;
alter table public.wallet_requests add constraint wallet_requests_method_check
  check(method in('bkash','nagad','rocket','upay','zinipay'));
update public.settings set value='{"zinipay_enabled":true}'::jsonb || value where key='shop';
create index if not exists orders_gateway_invoice_idx on public.orders(gateway_invoice_id);
create index if not exists wallet_req_gateway_invoice_idx on public.wallet_requests(gateway_invoice_id);

-- v8 multi-pack checkout + coupon system (existing installs; re-runnable, keeps all data).
alter table public.orders add column if not exists group_id uuid;
alter table public.orders add column if not exists coupon_code text;
alter table public.orders add column if not exists discount_bdt numeric(12,2) not null default 0;
create index if not exists orders_group_idx on public.orders(group_id);

create table if not exists public.coupons(
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  discount_type text not null default 'percent' check(discount_type in('percent','fixed')),
  discount_value numeric(12,2) not null check(discount_value>0),
  min_order int not null default 0 check(min_order>=0),
  max_discount int check(max_discount is null or max_discount>0),
  max_uses int check(max_uses is null or max_uses>0),
  used_count int not null default 0 check(used_count>=0),
  active boolean not null default true,
  expires_at timestamptz,
  created_at timestamptz not null default now());
create index if not exists coupons_code_idx on public.coupons(code);
-- Coupon codes are never listable by customers: admin-only RLS, the Edge
-- Function (service role) validates codes server-side.
alter table public.coupons enable row level security;
drop policy if exists coupons_admin_all on public.coupons;
create policy coupons_admin_all on public.coupons for all
  using(public.is_admin()) with check(public.is_admin());
revoke all on table public.coupons from public, anon;
grant select, insert, update, delete on table public.coupons to authenticated;
grant all on table public.coupons to service_role;

update public.settings set value='{"coupons_enabled":true}'::jsonb || value where key='shop';

-- RPC used ONLY by the Edge Function (service role): consume one coupon use
-- atomically, respecting active/expiry/max_uses. Returns true if consumed.
create or replace function public.use_coupon(p_code text) returns boolean
language plpgsql security definer set search_path=public as $$
begin
  update public.coupons set used_count=used_count+1
    where code=upper(trim(coalesce(p_code,''))) and active
      and (expires_at is null or expires_at>now())
      and (max_uses is null or used_count<max_uses);
  return found;
end $$;
revoke all on function public.use_coupon(text) from public, anon, authenticated;
grant execute on function public.use_coupon(text) to service_role;

-- Public order tracking now also returns fields/group/coupon info.
drop function if exists public.track_order(uuid, text);
create function public.track_order(p_id uuid, p_phone text)
returns table(id uuid, category_name text, offer_name text, quantity int,
  amount_bdt numeric, payment_method text, payment_state text, status text,
  api_status text, created_at timestamptz, fields jsonb, group_id uuid,
  coupon_code text, discount_bdt numeric)
language sql stable security definer set search_path=public as $$
  select o.id,o.category_name,o.offer_name,o.quantity,o.amount_bdt,o.payment_method,
         o.payment_state,o.status,o.api_status,o.created_at,o.fields,o.group_id,
         o.coupon_code,o.discount_bdt
  from public.orders o where o.id=p_id and o.phone=trim(p_phone) $$;
grant execute on function public.track_order(uuid,text) to anon, authenticated;

-- v10 reseller program (existing installs; re-runnable, keeps all data).
-- profiles.reseller_until: active resellers (reseller_until > now) buy at
-- settings.reseller_markup_percent (default 3%) instead of the normal
-- markup_percent (e.g. 6%). Monthly fee = settings.reseller_fee, set by the
-- owner in Admin -> Fees; 0 keeps reseller sales off. Custom price_overrides
-- stay exact for everyone. profiles RLS already lets a user read own row and
-- admin read/update all rows, so no policy change is needed; the Edge
-- Function (service role) sets reseller_until on buy/grant.
alter table public.profiles add column if not exists reseller_until timestamptz;
update public.settings
set value='{"reseller_fee":0,"reseller_markup_percent":3}'::jsonb || value
where key='shop';

-- v11: flash sale, referral, loyalty points, spin wheel (re-runnable).
alter table public.profiles add column if not exists referral_code text;
create unique index if not exists profiles_referral_code_idx
  on public.profiles(referral_code) where referral_code is not null;
alter table public.profiles add column if not exists referred_by uuid references public.profiles(id) on delete set null;
alter table public.profiles add column if not exists referral_rewarded boolean not null default false;
alter table public.profiles add column if not exists points int not null default 0 check(points>=0);
alter table public.profiles add column if not exists last_spin_at timestamptz;
alter table public.orders add column if not exists points_awarded boolean not null default false;
update public.settings set value='{"flash_sale_enabled":false,"flash_sale_percent":0,"flash_sale_ends_at":"","flash_sale_title":"Flash Sale","referral_reward":0,"referral_min_order":0,"points_percent":1,"points_value":10,"spin_enabled":true,"low_balance_alert":500,"page_faq":""}'::jsonb || value
where key='shop';

-- RPCs used ONLY by the Edge Function (service role): atomic points/spin.
create or replace function public.add_points(p_user uuid, p_points int) returns void
language plpgsql security definer set search_path=public as $$
begin
  update public.profiles set points=points+greatest(p_points,0) where id=p_user;
end $$;
create or replace function public.redeem_points(p_user uuid, p_points int) returns boolean
language plpgsql security definer set search_path=public as $$
begin
  update public.profiles set points=points-p_points
    where id=p_user and p_points>0 and points>=p_points and not banned;
  return found;
end $$;
create or replace function public.claim_spin(p_user uuid) returns boolean
language plpgsql security definer set search_path=public as $$
begin
  update public.profiles set last_spin_at=now()
    where id=p_user and not banned
      and (last_spin_at is null or last_spin_at < now() - interval '24 hours');
  return found;
end $$;
revoke all on function public.add_points(uuid,int) from public,anon,authenticated;
revoke all on function public.redeem_points(uuid,int) from public,anon,authenticated;
revoke all on function public.claim_spin(uuid) from public,anon,authenticated;
grant execute on function public.add_points(uuid,int) to service_role;
grant execute on function public.redeem_points(uuid,int) to service_role;
grant execute on function public.claim_spin(uuid) to service_role;

-- v12: profit report cost, fraud TrxID block list, verified badge (re-runnable).
-- orders.cost_bdt = supplier cost saved by the Edge Function at order time.
-- Old orders keep cost_bdt null; the admin report estimates those from
-- price_usd x quantity (price_usd is already BDT) and labels them estimated.
alter table public.orders add column if not exists cost_bdt numeric(12,2);

-- Fraud TrxID block list: admin-only table (NOT in public-readable settings).
create table if not exists public.blocked_trxids(
  trxid text primary key,
  note text not null default '',
  created_at timestamptz not null default now());
alter table public.blocked_trxids enable row level security;
drop policy if exists blocked_trxids_admin_all on public.blocked_trxids;
create policy blocked_trxids_admin_all on public.blocked_trxids for all
  using(public.is_admin()) with check(public.is_admin());
revoke all on table public.blocked_trxids from public, anon;
grant select, insert, update, delete on table public.blocked_trxids to authenticated;
grant all on table public.blocked_trxids to service_role;

-- Backstop: even a direct API insert cannot use a blocked TrxID.
create or replace function public.reject_blocked_trxid() returns trigger
language plpgsql security definer set search_path=public as $$
begin
  if new.trxid is not null and exists(
    select 1 from public.blocked_trxids where trxid=upper(trim(new.trxid))) then
    raise exception 'This TrxID is blocked. Please contact support.';
  end if;
  return new;
end $$;
drop trigger if exists orders_blocked_trxid on public.orders;
create trigger orders_blocked_trxid before insert on public.orders
  for each row execute function public.reject_blocked_trxid();
drop trigger if exists wallet_req_blocked_trxid on public.wallet_requests;
create trigger wallet_req_blocked_trxid before insert on public.wallet_requests
  for each row execute function public.reject_blocked_trxid();

update public.settings set value='{"verified_badge":true}'::jsonb || value
where key='shop';
