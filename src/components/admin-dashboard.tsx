"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { z } from "zod";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { ArrowLeft, BusFront, CalendarClock, LoaderCircle, LogOut, MessageCircle, Pencil, ShieldCheck, Trash2, UserRoundPlus, Users, Wrench, X } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { isSupabaseConfigured } from "@/lib/supabase/configured";

type RegisteredProfile = {
  id: string;
  full_name: string;
  phone: string;
  role: "passenger" | "driver" | "admin";
  created_at: string;
};
type UserRole = RegisteredProfile["role"];
type EditValues = { fullName: string; phone: string; role: UserRole; password: string };
type MaintenancePeriod = { id: string; starts_at: string; ends_at: string; reason: string };

const userSchema = z.object({
  fullName: z.string().trim().min(2, "Escribe el nombre completo.").max(100),
  phone: z.string().trim().min(7, "Escribe un teléfono válido.").max(20),
  password: z.string().min(8, "Usa al menos 8 caracteres.").max(72, "La contraseña es demasiado larga."),
  role: z.enum(["passenger", "driver", "admin"]),
});
type UserValues = z.infer<typeof userSchema>;

const maintenanceSchema = z.object({
  startsAt: z.string().min(1, "Indica cuándo empieza el mantenimiento."),
  durationMinutes: z.coerce.number().safe().int().min(1, "La duración debe ser de al menos un minuto."),
  reason: z.string().trim().max(200, "La descripción no puede superar 200 caracteres."),
}).refine(
  (values) => {
    const startsAt = Date.parse(values.startsAt);
    return Number.isFinite(startsAt) && Number.isFinite(new Date(startsAt + values.durationMinutes * 60_000).getTime());
  },
  { message: "Indica una fecha y una duración válidas.", path: ["startsAt"] },
);

export function AdminDashboard({ adminId, adminName }: { adminId: string; adminName: string }) {
  const supabase = useMemo(() => isSupabaseConfigured() ? createClient() : null, []);
  const router = useRouter();
  const [profiles, setProfiles] = useState<RegisteredProfile[]>([]);
  const [maintenancePeriods, setMaintenancePeriods] = useState<MaintenancePeriod[]>([]);
  const [loading, setLoading] = useState(Boolean(supabase));
  const [maintenanceLoading, setMaintenanceLoading] = useState(Boolean(supabase));
  const [savingMaintenance, setSavingMaintenance] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState("");
  const [editValues, setEditValues] = useState<EditValues | null>(null);
  const [busyUserId, setBusyUserId] = useState("");
  const [signingOut, setSigningOut] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [notice, setNotice] = useState("");
  const [maintenanceError, setMaintenanceError] = useState("");
  const [maintenanceNotice, setMaintenanceNotice] = useState("");
  const [maintenanceFormError, setMaintenanceFormError] = useState("");
  const [maintenanceValues, setMaintenanceValues] = useState({ startsAt: "", durationMinutes: "60", reason: "" });
  const { register, handleSubmit, reset, formState: { errors } } = useForm<UserValues>({
    resolver: zodResolver(userSchema),
    defaultValues: { fullName: "", phone: "", password: "", role: "driver" },
  });

  const loadProfiles = useCallback(async () => {
    if (!supabase) return;
    const { data, error } = await supabase
      .from("profiles")
      .select("id,full_name,phone,role,created_at")
      .order("created_at", { ascending: false });
    if (error) {
      setErrorMessage("No pudimos cargar las cuentas registradas. Intenta actualizar la página.");
    } else {
      setProfiles((data ?? []) as RegisteredProfile[]);
      setErrorMessage("");
    }
    setLoading(false);
  }, [supabase]);

  const loadMaintenance = useCallback(async () => {
    if (!supabase) return;
    const { data, error } = await supabase
      .from("vehicle_maintenance")
      .select("id,starts_at,ends_at,reason")
      .gte("ends_at", new Date().toISOString())
      .order("starts_at", { ascending: true });
    if (error) {
      setMaintenanceError("No pudimos cargar los horarios de mantenimiento. Revisa la migración de base de datos e inténtalo de nuevo.");
    } else {
      setMaintenancePeriods((data ?? []) as MaintenancePeriod[]);
      setMaintenanceError("");
    }
    setMaintenanceLoading(false);
  }, [supabase]);

  // Supabase's asynchronous response updates the profiles after the request completes.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void loadProfiles(); }, [loadProfiles]);
  // Supabase's asynchronous response updates the maintenance schedule after the request completes.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void loadMaintenance(); }, [loadMaintenance]);

  useEffect(() => {
    if (!supabase) return;
    const channel = supabase
      .channel("admin-registered-profiles")
      .on("postgres_changes", { event: "*", schema: "public", table: "profiles" }, () => { void loadProfiles(); })
      .on("postgres_changes", { event: "*", schema: "public", table: "vehicle_maintenance" }, () => { void loadMaintenance(); })
      .subscribe();
    return () => { void supabase.removeChannel(channel); };
  }, [loadMaintenance, loadProfiles, supabase]);

  async function scheduleMaintenance(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMaintenanceError("");
    setMaintenanceNotice("");
    setMaintenanceFormError("");
    const parsed = maintenanceSchema.safeParse(maintenanceValues);
    if (!parsed.success) {
      setMaintenanceFormError(parsed.error.issues[0]?.message ?? "Revisa las fechas del mantenimiento.");
      return;
    }
    if (!supabase) {
      setMaintenanceError("No hay conexión con Supabase. Revisa la configuración de la aplicación.");
      return;
    }

    setSavingMaintenance(true);
    try {
      const startsAt = toBogotaTimestamp(parsed.data.startsAt);
      const { error } = await supabase.from("vehicle_maintenance").insert({
        starts_at: startsAt,
        ends_at: new Date(Date.parse(startsAt) + parsed.data.durationMinutes * 60_000).toISOString(),
        reason: parsed.data.reason,
        created_by: adminId,
      });
      if (error) {
        setMaintenanceError(error.message.includes("puestos apartados o confirmados")
          ? "No puedes programar mantenimiento en un horario con puestos apartados o reservas confirmadas. Coordina primero esos viajes."
          : "No pudimos guardar el mantenimiento. Revisa los horarios e inténtalo de nuevo.");
        return;
      }
      setMaintenanceNotice("Horario de mantenimiento guardado. Los pasajeros verán el aviso y no podrán apartar los viajes afectados.");
      setMaintenanceValues({ startsAt: "", durationMinutes: "60", reason: "" });
      await loadMaintenance();
    } catch {
      setMaintenanceError("No pudimos guardar el mantenimiento. Revisa tu conexión e inténtalo de nuevo.");
    } finally {
      setSavingMaintenance(false);
    }
  }

  async function removeMaintenance(period: MaintenancePeriod) {
    if (!supabase || !window.confirm("¿Quitar este horario de mantenimiento? Los viajes de ese periodo volverán a estar disponibles.")) return;
    setMaintenanceError("");
    setMaintenanceNotice("");
    try {
      const { error } = await supabase.from("vehicle_maintenance").delete().eq("id", period.id);
      if (error) {
        setMaintenanceError("No pudimos quitar el horario de mantenimiento.");
        return;
      }
      setMaintenanceNotice("Horario de mantenimiento eliminado.");
      await loadMaintenance();
    } catch {
      setMaintenanceError("No pudimos quitar el horario de mantenimiento.");
    }
  }

  async function createUser(values: UserValues) {
    setCreating(true);
    setErrorMessage("");
    setNotice("");
    try {
      const response = await fetch("/api/admin/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(values),
      });
      const result = await response.json() as { message?: string; error?: string };
      if (!response.ok) {
        setErrorMessage(result.error ?? "No pudimos crear la cuenta. Inténtalo de nuevo.");
      } else {
        setNotice(result.message ?? "La cuenta quedó creada.");
        reset({ fullName: "", phone: "", password: "", role: "driver" });
        await loadProfiles();
      }
    } catch {
      setErrorMessage("No pudimos conectar con el servidor. Revisa tu conexión e inténtalo otra vez.");
    } finally {
      setCreating(false);
    }
  }

  function startEditing(profile: RegisteredProfile) {
    setEditingId(profile.id);
    setEditValues({ fullName: profile.full_name, phone: profile.phone, role: profile.role, password: "" });
    setErrorMessage("");
    setNotice("");
  }

  async function saveUser(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editValues || !editingId) return;
    setBusyUserId(editingId);
    setErrorMessage("");
    setNotice("");
    try {
      const response = await fetch("/api/admin/users", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: editingId, ...editValues }),
      });
      const result = await response.json() as { message?: string; error?: string };
      if (!response.ok) {
        setErrorMessage(result.error ?? "No pudimos actualizar la cuenta.");
        return;
      }
      setNotice(result.message ?? "La cuenta quedó actualizada.");
      setEditingId("");
      setEditValues(null);
      await loadProfiles();
    } catch {
      setErrorMessage("No pudimos conectar con el servidor. Inténtalo de nuevo.");
    } finally {
      setBusyUserId("");
    }
  }

  async function deleteUser(profile: RegisteredProfile) {
    const confirmed = window.confirm(
      `¿Borrar la cuenta de ${profile.full_name || profile.phone}? Esta acción también elimina su perfil, reservas, calificaciones y avisos. No se puede deshacer.`,
    );
    if (!confirmed) return;
    setBusyUserId(profile.id);
    setErrorMessage("");
    setNotice("");
    try {
      const response = await fetch("/api/admin/users", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: profile.id }),
      });
      const result = await response.json() as { message?: string; error?: string };
      if (!response.ok) {
        setErrorMessage(result.error ?? "No pudimos borrar la cuenta.");
        return;
      }
      setNotice(result.message ?? "La cuenta fue eliminada.");
      if (editingId === profile.id) {
        setEditingId("");
        setEditValues(null);
      }
      await loadProfiles();
    } catch {
      setErrorMessage("No pudimos conectar con el servidor. Inténtalo de nuevo.");
    } finally {
      setBusyUserId("");
    }
  }

  async function signOut() {
    if (!supabase) {
      setErrorMessage("No pudimos cerrar sesión porque falta la conexión con Supabase.");
      return;
    }
    setSigningOut(true);
    const { error } = await supabase.auth.signOut();
    if (error) {
      setErrorMessage("No pudimos cerrar sesión. Inténtalo de nuevo.");
      setSigningOut(false);
      return;
    }
    router.replace("/iniciar-sesion");
    router.refresh();
  }

  const drivers = profiles.filter((profile) => profile.role === "driver");
  const passengers = profiles.filter((profile) => profile.role === "passenger");
  const admins = profiles.filter((profile) => profile.role === "admin");

  return (
    <main className="app-shell">
      <section className="my-trips-card">
        <header className="booking-header">
          <Link className="brand" href="/"><span className="brand-mark"><BusFront size={24} strokeWidth={2.2} /></span><span>Transporte Isabel López</span></Link>
          <div className="driver-header-actions">
            <Link className="booking-profile" href="/"><ArrowLeft size={17} /> Inicio</Link>
            <button className="booking-profile" disabled={signingOut} onClick={() => void signOut()} type="button">
              {signingOut ? <LoaderCircle className="spin" size={17} /> : <LogOut size={17} />}
              {signingOut ? "Cerrando..." : "Cerrar sesión"}
            </button>
          </div>
        </header>
        <div className="booking-welcome">
          <p className="eyebrow">ADMINISTRACIÓN</p>
          <h1>Hola, {adminName.split(" ")[0] || "administrador"}</h1>
          <p>Revisa las cuentas registradas y administra quién puede conducir.</p>
        </div>
        {notice && <p className="form-message success" role="status">{notice}</p>}
        {errorMessage && <p className="form-message error" role="alert">{errorMessage}</p>}

        <section className="admin-driver-card" aria-labelledby="driver-heading">
          <h2 id="driver-heading"><ShieldCheck size={21} /> Crear cuenta de usuario</h2>
          <p>Define el acceso por teléfono y contraseña. El rol de administrador solo se puede asignar desde este panel.</p>
          <form className="admin-driver-form" onSubmit={handleSubmit(createUser)} noValidate>
            <label>Nombre completo<input autoComplete="name" placeholder="Ej. María Pérez" {...register("fullName")} />{errors.fullName && <small className="field-error">{errors.fullName.message}</small>}</label>
            <label>Teléfono<input autoComplete="tel" inputMode="tel" placeholder="Ej. 300 123 4567" {...register("phone")} />{errors.phone && <small className="field-error">{errors.phone.message}</small>}</label>
            <label>Contraseña inicial<input autoComplete="new-password" placeholder="Mínimo 8 caracteres" type="password" {...register("password")} />{errors.password && <small className="field-error">{errors.password.message}</small>}</label>
            <label>Rol<select {...register("role")}><option value="driver">Conductor</option><option value="passenger">Pasajero</option><option value="admin">Administrador</option></select>{errors.role && <small className="field-error">{errors.role.message}</small>}</label>
            <button className="button button-primary" disabled={creating} type="submit">{creating ? <><LoaderCircle className="spin" size={18} /> Creando cuenta...</> : <><UserRoundPlus size={18} /> Crear cuenta</>}</button>
          </form>
        </section>

        <section className="admin-driver-card maintenance-card" aria-labelledby="maintenance-heading">
          <h2 id="maintenance-heading"><Wrench size={21} /> Mantenimiento de la van</h2>
          <p>Programa cuándo no estará disponible el vehículo. Los pasajeros verán el aviso y no podrán reservar los horarios afectados.</p>
          {maintenanceNotice && <p className="form-message success" role="status">{maintenanceNotice}</p>}
          {maintenanceError && <p className="form-message error" role="alert">{maintenanceError}</p>}
          <form className="maintenance-form" onSubmit={(event) => void scheduleMaintenance(event)}>
            <label>Desde<input required type="datetime-local" value={maintenanceValues.startsAt} onChange={(event) => setMaintenanceValues({ ...maintenanceValues, startsAt: event.target.value })} /></label>
            <label>Duración (minutos)<input required type="number" min="1" step="1" placeholder="60" value={maintenanceValues.durationMinutes} onChange={(event) => setMaintenanceValues({ ...maintenanceValues, durationMinutes: event.target.value })} /></label>
            <label className="maintenance-reason">Detalle (opcional)<input maxLength={200} placeholder="Ej. Revisión técnico-mecánica" value={maintenanceValues.reason} onChange={(event) => setMaintenanceValues({ ...maintenanceValues, reason: event.target.value })} /></label>
            <button className="button button-primary" disabled={savingMaintenance} type="submit">
              {savingMaintenance ? <><LoaderCircle className="spin" size={18} /> Guardando...</> : <><CalendarClock size={18} /> Programar mantenimiento</>}
            </button>
          </form>
          {maintenanceFormError && <p className="field-error" role="alert">{maintenanceFormError}</p>}
          <div className="maintenance-list" aria-live="polite">
            {maintenanceLoading ? (
              <div className="loading-card"><LoaderCircle className="spin" size={20} /> Cargando horarios...</div>
            ) : maintenancePeriods.length === 0 ? (
              <p className="maintenance-empty">No hay mantenimientos programados.</p>
            ) : maintenancePeriods.map((period) => (
              <article className="maintenance-period" key={period.id}>
                <div>
                  <strong><Wrench size={16} /> {formatMaintenancePeriod(period.starts_at, period.ends_at)}</strong>
                  <span>Duración: {formatDuration(period.starts_at, period.ends_at)}</span>
                  {period.reason && <span>{period.reason}</span>}
                </div>
                <button className="button button-secondary" disabled={savingMaintenance} onClick={() => void removeMaintenance(period)} type="button">Quitar</button>
              </article>
            ))}
          </div>
        </section>

        <div className="admin-counts">
          <span><Users size={20} /> {drivers.length} conductores</span>
          <span><Users size={20} /> {passengers.length} pasajeros</span>
          <span><ShieldCheck size={20} /> {admins.length} administradores</span>
        </div>
        <section className="admin-users-section">
          <h2>Cuentas registradas</h2>
          {loading ? (
            <div className="loading-card"><LoaderCircle className="spin" size={22} /> Cargando cuentas...</div>
          ) : profiles.length === 0 ? (
            <div className="empty-state"><div className="empty-icon"><Users size={25} /></div><h3>Aún no hay cuentas</h3><p>Cuando las personas se registren, aparecerán aquí.</p></div>
          ) : (
            <div className="admin-user-list">
              {profiles.map((profile) => (
                <article className="admin-user-card" key={profile.id}>
                  <div className="admin-user-avatar">{profile.full_name.trim().charAt(0).toUpperCase() || "U"}</div>
                  <div className="admin-user-info">
                    <strong>{profile.full_name}</strong>
                    <span><MessageCircle size={15} /> {profile.phone || "Sin teléfono"}</span>
                    <small>Registrado el {formatDate(profile.created_at)}</small>
                  </div>
                  <span className={`admin-role role-${profile.role}`}>{roleLabel(profile.role)}</span>
                  <div className="admin-user-actions">
                    <button className="button button-secondary" disabled={busyUserId === profile.id} onClick={() => startEditing(profile)} type="button"><Pencil size={16} /> Editar</button>
                    <button className="button button-danger" disabled={busyUserId === profile.id || profile.id === adminId} onClick={() => void deleteUser(profile)} type="button"><Trash2 size={16} /> Borrar</button>
                  </div>
                  {editingId === profile.id && editValues && (
                    <form className="admin-user-edit" onSubmit={saveUser}>
                      <label>Nombre<input autoComplete="name" required value={editValues.fullName} onChange={(event) => setEditValues({ ...editValues, fullName: event.target.value })} /></label>
                      <label>Teléfono<input autoComplete="tel" inputMode="tel" required value={editValues.phone} onChange={(event) => setEditValues({ ...editValues, phone: event.target.value })} /></label>
                      <label>Rol<select value={editValues.role} onChange={(event) => setEditValues({ ...editValues, role: event.target.value as UserRole })}><option value="passenger">Pasajero</option><option value="driver">Conductor</option><option value="admin">Administrador</option></select></label>
                      <label>Nueva contraseña <span className="admin-edit-hint">(opcional)</span><input autoComplete="new-password" minLength={8} placeholder="Déjala vacía para no cambiarla" type="password" value={editValues.password} onChange={(event) => setEditValues({ ...editValues, password: event.target.value })} /></label>
                      <div className="admin-user-edit-actions">
                        <button className="button button-primary" disabled={busyUserId === profile.id} type="submit">{busyUserId === profile.id ? <LoaderCircle className="spin" size={17} /> : <ShieldCheck size={17} />} Guardar</button>
                        <button className="button button-secondary" onClick={() => { setEditingId(""); setEditValues(null); }} type="button"><X size={17} /> Cancelar</button>
                      </div>
                    </form>
                  )}
                </article>
              ))}
            </div>
          )}
        </section>
      </section>
    </main>
  );
}

function roleLabel(role: RegisteredProfile["role"]) {
  if (role === "admin") return "Administrador";
  if (role === "driver") return "Conductor";
  return "Pasajero";
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("es-CO", { timeZone: "America/Bogota", day: "numeric", month: "short", year: "numeric" }).format(new Date(value));
}

function formatMaintenancePeriod(startsAt: string, endsAt: string) {
  const format = (value: string) => new Intl.DateTimeFormat("es-CO", {
    timeZone: "America/Bogota",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(value));
  return `${format(startsAt)} – ${format(endsAt)}`;
}

function formatDuration(startsAt: string, endsAt: string) {
  const totalMinutes = Math.round((Date.parse(endsAt) - Date.parse(startsAt)) / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours && minutes) return `${hours} h ${minutes} min`;
  if (hours) return `${hours} h`;
  return `${minutes} min`;
}

function toBogotaTimestamp(value: string) {
  return new Date(`${value}:00-05:00`).toISOString();
}
