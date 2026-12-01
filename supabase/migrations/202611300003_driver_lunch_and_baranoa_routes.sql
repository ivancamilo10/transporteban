create table public.driver_lunch_breaks (
  id uuid primary key default gen_random_uuid(),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint driver_lunch_breaks_valid_period check (ends_at > starts_at)
);

create index driver_lunch_breaks_period_idx
on public.driver_lunch_breaks (starts_at, ends_at);

alter table public.driver_lunch_breaks enable row level security;

create policy "Driver lunch schedules are visible to everyone"
on public.driver_lunch_breaks for select to anon, authenticated
using (true);

create policy "Drivers and admins manage lunch schedules"
on public.driver_lunch_breaks for all to authenticated
using (public.is_driver() or public.is_admin())
with check (
  (public.is_driver() and created_by = (select auth.uid()))
  or public.is_admin()
);

grant select on public.driver_lunch_breaks to anon, authenticated;
grant insert, update, delete on public.driver_lunch_breaks to authenticated;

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
    ) or exists (
      select 1
      from public.trips trip
      join public.driver_lunch_breaks lunch
        on trip.fecha_salida >= lunch.starts_at
        and trip.fecha_salida < lunch.ends_at
      where trip.id = new.trip_id
    ) then
      raise exception using message = 'Este horario no está disponible por mantenimiento o almuerzo del conductor.';
    end if;
  end if;

  return new;
end;
$$;

create or replace function public.prevent_driver_lunch_with_booked_seats()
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
    raise exception using message = 'No se puede registrar el almuerzo mientras haya puestos apartados o confirmados en ese horario.';
  end if;

  return new;
end;
$$;

create trigger driver_lunch_prevent_booked_seats
before insert or update of starts_at, ends_at on public.driver_lunch_breaks
for each row execute function public.prevent_driver_lunch_with_booked_seats();

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'driver_lunch_breaks'
  ) then
    alter publication supabase_realtime add table public.driver_lunch_breaks;
  end if;
end;
$$;

insert into public.trip_templates (origen, destino, hora, dias_semana, precio, activo)
values
  ('Isabel López', 'Baranoa, Atlántico', time '17:00', array[1,2,3,4,5]::smallint[], null, true),
  ('Isabel López', 'Baranoa, Atlántico', time '18:00', array[1,2,3,4,5]::smallint[], null, true),
  ('Isabel López', 'Baranoa, Atlántico', time '19:00', array[1,2,3,4,5]::smallint[], null, true),
  ('Baranoa, Atlántico', 'Isabel López', time '17:30', array[1,2,3,4,5]::smallint[], null, true),
  ('Baranoa, Atlántico', 'Isabel López', time '18:30', array[1,2,3,4,5]::smallint[], null, true),
  ('Baranoa, Atlántico', 'Isabel López', time '19:30', array[1,2,3,4,5]::smallint[], null, true)
on conflict (origen, destino, hora, dias_semana) do nothing;

select public.generate_regular_trips();
