do $preflight$
declare
  v_reservations_oid oid := to_regclass('public.catalog_reservations');
  v_catalog_oid oid := to_regclass('public.catalog');
  v_relkind "char";
begin
  if v_catalog_oid is null
    or not exists (
      select 1
      from pg_attribute a
      where a.attrelid = v_catalog_oid
        and a.attname = 'id'
        and a.atttypid = to_regtype('text')
        and a.attnum > 0
        and not a.attisdropped
    ) then
    raise exception 'Expected public.catalog.id to exist with type text.';
  end if;

  if v_reservations_oid is not null then
    select c.relkind
    into v_relkind
    from pg_class c
    where c.oid = v_reservations_oid;

    if v_relkind not in ('r', 'p') then
      raise exception
        'public.catalog_reservations exists but is not a table; refusing to alter it.';
    end if;

    if exists (
      select 1
      from (
        values
          ('id', 'uuid'),
          ('booking_reference', 'text'),
          ('user_id', 'uuid'),
          ('catalog_id', 'text'),
          ('catalog_title', 'text'),
          ('location', 'text'),
          ('visitor_name', 'text'),
          ('visitor_email', 'text'),
          ('visit_date', 'date'),
          ('visitors', 'integer'),
          ('subtotal', 'numeric'),
          ('vat_amount', 'numeric'),
          ('total_amount', 'numeric'),
          ('downpayment_amount', 'numeric'),
          ('remaining_balance', 'numeric'),
          ('booking_status', 'text'),
          ('payment_status', 'text'),
          ('reservation_qr_code', 'text'),
          ('payment_reference', 'text'),
          ('payment_method', 'text'),
          ('paid_at', 'timestamp with time zone'),
          ('expires_at', 'timestamp with time zone'),
          ('created_at', 'timestamp with time zone'),
          ('updated_at', 'timestamp with time zone')
      ) as required(column_name, type_name)
      left join pg_attribute a
        on a.attrelid = v_reservations_oid
        and a.attname = required.column_name
        and a.attnum > 0
        and not a.attisdropped
      where a.attname is null
        or a.atttypid <> to_regtype(required.type_name)
    ) then
      raise exception
        'public.catalog_reservations already exists with an unexpected schema; refusing to alter it.';
    end if;

    if exists (
      select 1
      from pg_constraint c
      where c.conrelid = v_reservations_oid
        and c.contype = 'c'
        and c.conname <> 'catalog_reservations_booking_status_check'
        and pg_get_constraintdef(c.oid) ilike '%booking_status%'
        and (
          pg_get_constraintdef(c.oid) not ilike '%pending%'
          or pg_get_constraintdef(c.oid) not ilike '%confirmed%'
          or pg_get_constraintdef(c.oid) not ilike '%cancelled%'
          or pg_get_constraintdef(c.oid) not ilike '%expired%'
        )
    ) then
      raise exception
        'Existing booking_status constraint does not permit the catalog reservation lifecycle.';
    end if;

    if exists (
      select 1
      from pg_constraint c
      where c.conrelid = v_reservations_oid
        and c.contype = 'c'
        and c.conname <> 'catalog_reservations_payment_status_check'
        and pg_get_constraintdef(c.oid) ilike '%payment_status%'
        and (
          pg_get_constraintdef(c.oid) not ilike '%pending_payment%'
          or pg_get_constraintdef(c.oid) not ilike '%pending%'
          or pg_get_constraintdef(c.oid) not ilike '%partial%'
          or pg_get_constraintdef(c.oid) not ilike '%paid%'
          or pg_get_constraintdef(c.oid) not ilike '%cancelled%'
          or pg_get_constraintdef(c.oid) not ilike '%expired%'
        )
    ) then
      raise exception
        'Existing payment_status constraint does not permit the catalog reservation lifecycle.';
    end if;

    if exists (
      select 1
      from pg_constraint c
      where c.conrelid = v_reservations_oid
        and c.contype = 'c'
        and c.conname <> 'catalog_reservations_payment_method_check'
        and pg_get_constraintdef(c.oid) ilike '%payment_method%'
        and (
          pg_get_constraintdef(c.oid) not ilike '%QR Ph%'
          or pg_get_constraintdef(c.oid) not ilike '%GCash%'
          or pg_get_constraintdef(c.oid) not ilike '%Maya%'
          or pg_get_constraintdef(c.oid) not ilike '%Credit/Debit Card%'
          or pg_get_constraintdef(c.oid) not ilike '%Bank Transfer%'
        )
    ) then
      raise exception
        'Existing payment_method constraint does not support all frontend methods.';
    end if;
  end if;
end
$preflight$;

create table if not exists public.catalog_reservations (
  id uuid primary key default gen_random_uuid(),
  booking_reference text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  catalog_id text not null references public.catalog(id) on update cascade on delete restrict,
  catalog_title text not null,
  location text,
  visitor_name text not null,
  visitor_email text not null,
  visit_date date not null,
  visitors integer not null check (visitors between 1 and 50),
  subtotal numeric(12, 2) not null check (subtotal >= 0),
  vat_amount numeric(12, 2) not null check (vat_amount >= 0),
  total_amount numeric(12, 2) not null check (total_amount >= 0),
  downpayment_amount numeric(12, 2) not null check (downpayment_amount >= 0),
  remaining_balance numeric(12, 2) not null check (remaining_balance >= 0),
  booking_status text not null,
  payment_status text not null,
  reservation_qr_code text unique,
  payment_reference text,
  payment_method text,
  paid_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.catalog_reservations
  drop constraint if exists catalog_reservations_booking_status_check;
alter table public.catalog_reservations
  add constraint catalog_reservations_booking_status_check
  check (booking_status in ('pending', 'confirmed', 'cancelled', 'expired'));

alter table public.catalog_reservations
  drop constraint if exists catalog_reservations_payment_status_check;
alter table public.catalog_reservations
  add constraint catalog_reservations_payment_status_check
  check (payment_status in ('pending_payment', 'pending', 'partial', 'paid', 'cancelled', 'expired'));

alter table public.catalog_reservations
  drop constraint if exists catalog_reservations_payment_method_check;
alter table public.catalog_reservations
  add constraint catalog_reservations_payment_method_check
  check (
    payment_method is null
    or payment_method in ('QR Ph', 'GCash', 'Maya', 'Credit/Debit Card', 'Bank Transfer')
  );

create unique index if not exists catalog_reservations_booking_reference_uidx
  on public.catalog_reservations (booking_reference);
create unique index if not exists catalog_reservations_payment_reference_uidx
  on public.catalog_reservations (payment_reference);
create index if not exists catalog_reservations_user_created_idx
  on public.catalog_reservations (user_id, created_at desc);

do $catalog_fk$
declare
  v_reservations_oid oid := to_regclass('public.catalog_reservations');
  v_catalog_oid oid := to_regclass('public.catalog');
  v_reservation_catalog_att smallint;
  v_catalog_id_att smallint;
begin
  select a.attnum into v_reservation_catalog_att
  from pg_attribute a
  where a.attrelid = v_reservations_oid
    and a.attname = 'catalog_id'
    and a.attnum > 0
    and not a.attisdropped;

  select a.attnum into v_catalog_id_att
  from pg_attribute a
  where a.attrelid = v_catalog_oid
    and a.attname = 'id'
    and a.attnum > 0
    and not a.attisdropped;

  if exists (
    select 1
    from pg_constraint c
    where c.conrelid = v_reservations_oid
      and c.contype = 'f'
      and v_reservation_catalog_att = any(c.conkey)
      and c.confrelid <> v_catalog_oid
  ) then
    raise exception
      'catalog_reservations.catalog_id references another table; refusing to change that relationship.';
  end if;

  if not exists (
    select 1
    from pg_constraint c
    where c.conrelid = v_reservations_oid
      and c.contype = 'f'
      and c.confrelid = v_catalog_oid
      and c.conkey = array[v_reservation_catalog_att]
      and c.confkey = array[v_catalog_id_att]
  ) then
    alter table public.catalog_reservations
      add constraint catalog_reservations_catalog_id_fkey
      foreign key (catalog_id)
      references public.catalog(id)
      on update cascade
      on delete restrict
      not valid;
  end if;
end
$catalog_fk$;

do $user_fk$
declare
  v_reservations_oid oid := to_regclass('public.catalog_reservations');
  v_users_oid oid := to_regclass('auth.users');
  v_reservation_user_att smallint;
  v_user_id_att smallint;
begin
  if v_users_oid is null then
    raise exception 'Expected auth.users to exist.';
  end if;

  select a.attnum into v_reservation_user_att
  from pg_attribute a
  where a.attrelid = v_reservations_oid
    and a.attname = 'user_id'
    and a.attnum > 0
    and not a.attisdropped;

  select a.attnum into v_user_id_att
  from pg_attribute a
  where a.attrelid = v_users_oid
    and a.attname = 'id'
    and a.atttypid = to_regtype('uuid')
    and a.attnum > 0
    and not a.attisdropped;

  if v_user_id_att is null then
    raise exception 'Expected auth.users.id to exist with type uuid.';
  end if;

  if exists (
    select 1
    from pg_constraint c
    where c.conrelid = v_reservations_oid
      and c.contype = 'f'
      and v_reservation_user_att = any(c.conkey)
      and c.confrelid <> v_users_oid
  ) then
    raise exception
      'catalog_reservations.user_id references another table; refusing to change that relationship.';
  end if;

  if not exists (
    select 1
    from pg_constraint c
    where c.conrelid = v_reservations_oid
      and c.contype = 'f'
      and c.confrelid = v_users_oid
      and c.conkey = array[v_reservation_user_att]
      and c.confkey = array[v_user_id_att]
  ) then
    alter table public.catalog_reservations
      add constraint catalog_reservations_user_id_fkey
      foreign key (user_id)
      references auth.users(id)
      on delete cascade
      not valid;
  end if;
end
$user_fk$;

alter table public.catalog_reservations enable row level security;
grant select on public.catalog_reservations to authenticated;

do $policy$
begin
  if not exists (
    select 1
    from pg_policies
    where schemaname = 'public'
      and tablename = 'catalog_reservations'
      and policyname = 'Users can view their catalog reservations'
  ) then
    execute $create_policy$
      create policy "Users can view their catalog reservations"
      on public.catalog_reservations
      for select
      to authenticated
      using (auth.uid() = user_id)
    $create_policy$;
  end if;
end
$policy$;

create or replace function public.create_catalog_reservation(
  p_catalog_id text,
  p_visit_date date,
  p_visitors integer,
  p_visitor_name text,
  p_visitor_email text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_title text;
  v_location text;
  v_status text;
  v_price numeric;
  v_subtotal numeric(12, 2);
  v_vat numeric(12, 2);
  v_total numeric(12, 2);
  v_downpayment numeric(12, 2);
  v_remaining numeric(12, 2);
  v_booking_reference text;
  v_reservation public.catalog_reservations%rowtype;
begin
  if v_user_id is null then
    raise exception 'Sign in before creating a reservation.';
  end if;
  if p_visit_date is null or p_visit_date < current_date then
    raise exception 'Choose a valid visit date.';
  end if;
  if p_visitors is null or p_visitors < 1 or p_visitors > 50 then
    raise exception 'Number of visitors must be between 1 and 50.';
  end if;
  if nullif(trim(p_visitor_name), '') is null
    or nullif(trim(p_visitor_email), '') is null then
    raise exception 'Guest name and email are required.';
  end if;

  select
    c.title,
    c.location,
    c.status,
    case
      when trim(coalesce(c.price::text, '')) ~ '^[0-9]+([.][0-9]+)?$'
        then trim(c.price::text)::numeric
      else null
    end
  into v_title, v_location, v_status, v_price
  from public.catalog c
  where c.id = p_catalog_id
  limit 1;

  if not found or v_status is distinct from 'active' then
    raise exception 'This destination is not available for booking.';
  end if;
  if v_price is null or v_price < 0 then
    raise exception 'This destination does not have a valid booking price.';
  end if;

  v_subtotal := round(v_price * p_visitors, 2);
  v_vat := round(v_subtotal * 0.12, 2);
  v_total := round(v_subtotal + v_vat, 2);
  v_downpayment := round(v_total * 0.15, 2);
  v_remaining := round(v_total * 0.85, 2);
  v_booking_reference :=
    'CAT-' || to_char(clock_timestamp() at time zone 'UTC', 'YYYYMMDD') ||
    '-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10));

  insert into public.catalog_reservations (
    booking_reference,
    user_id,
    catalog_id,
    catalog_title,
    location,
    visitor_name,
    visitor_email,
    visit_date,
    visitors,
    subtotal,
    vat_amount,
    total_amount,
    downpayment_amount,
    remaining_balance,
    booking_status,
    payment_status,
    reservation_qr_code,
    expires_at
  )
  values (
    v_booking_reference,
    v_user_id,
    p_catalog_id,
    v_title,
    v_location,
    trim(p_visitor_name),
    trim(p_visitor_email),
    p_visit_date,
    p_visitors,
    v_subtotal,
    v_vat,
    v_total,
    v_downpayment,
    v_remaining,
    case when v_total = 0 then 'confirmed' else 'pending' end,
    case when v_total = 0 then 'paid' else 'pending_payment' end,
    case
      when v_total = 0 then 'CATALOG-RESERVATION|REF:' || v_booking_reference
      else null
    end,
    case when v_total = 0 then null else now() + interval '15 minutes' end
  )
  returning * into v_reservation;

  return to_jsonb(v_reservation) || jsonb_build_object('success', true);
end;
$$;

create or replace function public.confirm_catalog_downpayment(
  p_booking_reference text,
  p_payment_method text,
  p_payment_reference text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_reservation public.catalog_reservations%rowtype;
  v_allowed_methods constant text[] := array[
    'QR Ph',
    'GCash',
    'Maya',
    'Credit/Debit Card',
    'Bank Transfer'
  ];
begin
  if auth.uid() is null then
    raise exception 'Sign in before confirming payment.';
  end if;
  if nullif(trim(p_payment_reference), '') is null then
    raise exception 'A payment reference is required.';
  end if;
  if p_payment_method is null
    or not (p_payment_method = any(v_allowed_methods)) then
    raise exception 'Select a supported payment method.';
  end if;

  update public.catalog_reservations
  set booking_status = 'confirmed',
      payment_status = 'partial',
      payment_reference = trim(p_payment_reference),
      payment_method = p_payment_method,
      paid_at = now(),
      reservation_qr_code = 'CATALOG-RESERVATION|REF:' || booking_reference,
      updated_at = now()
  where booking_reference = p_booking_reference
    and user_id = auth.uid()
    and booking_status = 'pending'
    and payment_status in ('pending_payment', 'pending')
    and expires_at > now()
  returning * into v_reservation;

  if not found then
    raise exception 'Payment is unavailable, expired, or already processed.';
  end if;

  return to_jsonb(v_reservation) || jsonb_build_object('success', true);
end;
$$;

create or replace function public.cancel_catalog_reservation(
  p_booking_reference text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_reservation public.catalog_reservations%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Sign in before cancelling a reservation.';
  end if;

  update public.catalog_reservations
  set booking_status = 'cancelled',
      payment_status = 'cancelled',
      updated_at = now()
  where booking_reference = p_booking_reference
    and user_id = auth.uid()
    and booking_status = 'pending'
    and payment_status in ('pending_payment', 'pending')
  returning * into v_reservation;

  if not found then
    raise exception 'This reservation cannot be cancelled.';
  end if;

  return to_jsonb(v_reservation) || jsonb_build_object('success', true);
end;
$$;

create or replace function public.expire_catalog_reservation(
  p_booking_reference text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_reservation public.catalog_reservations%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Sign in before expiring a reservation.';
  end if;

  update public.catalog_reservations
  set booking_status = 'expired',
      payment_status = 'expired',
      updated_at = now()
  where booking_reference = p_booking_reference
    and user_id = auth.uid()
    and booking_status = 'pending'
    and payment_status in ('pending_payment', 'pending')
    and expires_at <= now()
  returning * into v_reservation;

  if not found then
    raise exception 'This reservation has not expired or is no longer pending.';
  end if;

  return to_jsonb(v_reservation) || jsonb_build_object('success', true);
end;
$$;

revoke all on function public.create_catalog_reservation(text, date, integer, text, text) from public, anon;
revoke all on function public.confirm_catalog_downpayment(text, text, text) from public, anon;
revoke all on function public.cancel_catalog_reservation(text) from public, anon;
revoke all on function public.expire_catalog_reservation(text) from public, anon;

grant execute on function public.create_catalog_reservation(text, date, integer, text, text) to authenticated;
grant execute on function public.confirm_catalog_downpayment(text, text, text) to authenticated;
grant execute on function public.cancel_catalog_reservation(text) to authenticated;
grant execute on function public.expire_catalog_reservation(text) to authenticated;

notify pgrst, 'reload schema';
