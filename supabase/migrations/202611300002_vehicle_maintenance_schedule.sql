create table public.vehicle_maintenance (
  id uuid primary key default gen_random_uuid(),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  reason text not null default '' check (char_length(reason) <= 200),
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint vehicle_maintenance_valid_period check (ends_at > starts_at)
);

create index vehicle_maintenance_period_idx
on public.vehicle_maintenance (starts_at, ends_at);

alter table public.vehicle_maintenance enable row level security;

create policy "Maintenance schedule is visible to everyone"
on public.vehicle_maintenance for select to anon, authenticated
using (true);

create policy "Admins manage vehicle maintenance"
on public.vehicle_maintenance for all to authenticated
using (public.is_admin())
with check (public.is_admin());

grant select on public.vehicle_maintenance to anon, authenticated;
grant insert, update, delete on public.vehicle_maintenance to authenticated;

create or replace function public.prevent_seat_booking_during_maintenance()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.estado in ('reservado_temporal', 'ocupado') then
    perform pg_advisory_xact_lock(20261130, 1);

    if exists (
        select 1
        from public.trips trip
        join public.vehicle_maintenance maintenance
          on trip.fecha_salida >= maintenance.starts_at
          and trip.fecha_salida < maintenance.ends_at
        where trip.id = new.trip_id
      ) then
      raise exception using message = 'La van está en mantenimiento durante este horario.';
    end if;
  end if;

  return new;
end;
$$;

create trigger seats_prevent_maintenance_booking
before insert or update of estado on public.seats
for each row execute function public.prevent_seat_booking_during_maintenance();

create or replace function public.prevent_maintenance_with_booked_seats()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(20261130, 1);

  if exists (
    select 1
    from public.seats seat
    join public.trips trip on trip.id = seat.trip_id
    where trip.fecha_salida >= new.starts_at
      and trip.fecha_salida < new.ends_at
      and (
        seat.estado = 'ocupado'
        or (seat.estado = 'reservado_temporal' and seat.hold_expires_at > now())
      )
  ) then
    raise exception using message = 'No se puede programar mantenimiento mientras haya puestos apartados o confirmados en ese horario.';
  end if;

  return new;
end;
$$;

create trigger vehicle_maintenance_prevent_booked_seats
before insert or update of starts_at, ends_at on public.vehicle_maintenance
for each row execute function public.prevent_maintenance_with_booked_seats();

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'vehicle_maintenance'
  ) then
    alter publication supabase_realtime add table public.vehicle_maintenance;
  end if;
end;
$$;
