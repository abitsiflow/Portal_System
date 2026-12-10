alter table public.catalog_reservations
  drop constraint if exists catalog_reservations_payment_method_check;

alter table public.catalog_reservations
  add constraint catalog_reservations_payment_method_check
  check (
    payment_method is null
    or payment_method in (
      'GCash',
      'QRPH',
      'PayMaya',
      'QR Ph',
      'Maya',
      'PayPal',
      'Credit/Debit Card',
      'Bank Transfer'
    )
  );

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
    'GCash',
    'QRPH',
    'PayMaya'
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

create or replace function public.confirm_hotel_downpayment(
  p_booking_reference text,
  p_payment_method text default 'QRPH'::text
)
returns json
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_res public.hotel_reservations%rowtype;
  v_ref text;
begin
  select * into v_res
  from public.hotel_reservations
  where booking_reference = p_booking_reference
    and user_id = auth.uid()
  for update;

  if not found then
    raise exception 'BOOKING_NOT_FOUND';
  end if;
  if v_res.booking_status = 'cancelled' then
    raise exception 'BOOKING_CANCELLED';
  end if;

  if v_res.payment_status in ('partial', 'paid') then
    return json_build_object(
      'booking_reference', v_res.booking_reference,
      'payment_status', v_res.payment_status,
      'payment_reference', v_res.payment_reference
    );
  end if;

  if p_payment_method is null
    or p_payment_method not in ('GCash', 'QRPH', 'PayMaya') then
    raise exception 'UNSUPPORTED_PAYMENT_METHOD';
  end if;

  if not exists (
    select 1
    from public.hotel_payment_methods
    where method_name = p_payment_method
      and is_active = true
  ) then
    raise exception 'PAYMENT_METHOD_INACTIVE';
  end if;

  v_ref := 'SIM-' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 10));

  update public.hotel_reservations
  set payment_status = 'partial',
      payment_reference = v_ref,
      paid_at = now(),
      updated_at = now()
  where id = v_res.id;

  update public.hotel_records
  set payment_status = 'partial',
      payment_method = p_payment_method,
      payment_reference = v_ref,
      paid_at = now(),
      updated_at = now()
  where reservation_id = v_res.id
     or booking_reference = p_booking_reference;

  return json_build_object(
    'booking_reference', p_booking_reference,
    'payment_status', 'partial',
    'payment_reference', v_ref
  );
end;
$function$;

create or replace function public.validate_hotel_payment_method()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if tg_op = 'UPDATE' then
    if new.payment_method is not distinct from old.payment_method
      and new.payment_status is not distinct from old.payment_status then
      return new;
    end if;
    if new.payment_method is not distinct from old.payment_method
      and old.payment_status in ('partial', 'paid')
      and new.payment_status in ('partial', 'paid') then
      return new;
    end if;
    if new.payment_method is not distinct from old.payment_method
      and new.payment_status not in ('partial', 'paid') then
      return new;
    end if;
  end if;

  if new.payment_method is null then
    if new.payment_status in ('partial', 'paid') then
      raise exception 'UNSUPPORTED_PAYMENT_METHOD';
    end if;
    return new;
  end if;

  if new.payment_method not in ('GCash', 'QRPH', 'PayMaya') then
    raise exception 'UNSUPPORTED_PAYMENT_METHOD';
  end if;

  if not exists (
    select 1
    from public.hotel_payment_methods
    where method_name = new.payment_method
      and is_active = true
  ) then
    raise exception 'PAYMENT_METHOD_INACTIVE';
  end if;

  return new;
end;
$function$;

drop trigger if exists hotel_records_validate_payment_method
  on public.hotel_records;

create trigger hotel_records_validate_payment_method
before insert or update on public.hotel_records
for each row
execute function public.validate_hotel_payment_method();
