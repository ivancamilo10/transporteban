do $$
begin
  if exists (
    select 1
    from public.seats s
    join public.trips t on t.id = s.trip_id
    where s.seat_number > 6
      and t.fecha_salida > now()
      and (
        exists (select 1 from public.bookings b where b.trip_id = s.trip_id and b.seat_number = s.seat_number)
        or exists (select 1 from public.waitlist w where w.trip_id = s.trip_id and w.seat_number = s.seat_number)
      )
  ) then
    raise exception 'Cannot reduce capacity while future trips have bookings or waitlist claims above seat 6.';
  end if;
end $$;

update public.vehicle
set capacidad_pasajeros = 6,
    updated_at = now()
where id = 1
  and capacidad_pasajeros <> 6;

delete from public.seats s
using public.trips t
where s.trip_id = t.id
  and s.seat_number > 6
  and t.fecha_salida > now();
