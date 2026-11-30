import { createClient as createSupabaseAdminClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { getPhoneLoginEmail } from "@/lib/phone-login";

export const runtime = "nodejs";

const userSchema = z.object({
  fullName: z.string().trim().min(2, "Escribe el nombre completo.").max(100),
  phone: z.string().trim().min(7, "Escribe un teléfono válido.").max(20),
  password: z.string().min(8, "Usa al menos 8 caracteres.").max(72, "La contraseña es demasiado larga."),
  role: z.enum(["passenger", "driver", "admin"]),
});

const editSchema = z.object({
  id: z.string().uuid(),
  fullName: z.string().trim().min(2, "Escribe el nombre completo.").max(100),
  phone: z.string().trim().min(7, "Escribe un teléfono válido.").max(20),
  password: z.string().max(72, "La contraseña es demasiado larga.").optional(),
  role: z.enum(["passenger", "driver", "admin"]),
});

async function getAuthorizedAdmin() {
  const supabase = await createClient();
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) return { error: NextResponse.json({ error: "Inicia sesión para continuar." }, { status: 401 }) };

  const { data: profile, error: profileError } = await supabase
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .maybeSingle();

  if (profileError) return { error: NextResponse.json({ error: "No pudimos verificar tu cuenta." }, { status: 500 }) };
  if (profile?.role !== "admin") return { error: NextResponse.json({ error: "Solo el administrador puede gestionar cuentas." }, { status: 403 }) };

  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!serviceRoleKey || !supabaseUrl) {
    return { error: NextResponse.json({ error: "Falta configurar la llave privada de Supabase para gestionar cuentas." }, { status: 503 }) };
  }

  return {
    user,
    adminClient: createSupabaseAdminClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    }),
  };
}

async function phoneAlreadyInUse(
  adminClient: NonNullable<Awaited<ReturnType<typeof getAuthorizedAdmin>>["adminClient"]>,
  phone: string,
  exceptId?: string,
) {
  const { data, error } = await adminClient.rpc("lookup_auth_user_ids_by_phone", { p_phone: phone });
  if (error) return { error: "No pudimos validar el número de teléfono. Inténtalo más tarde." };
  if ((data ?? []).some((id: string) => id !== exceptId)) {
    return { error: "Ya existe una cuenta con ese número de teléfono." };
  }
  return { error: null };
}

export async function POST(request: Request) {
  const authorization = await getAuthorizedAdmin();
  if ("error" in authorization) return authorization.error;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Los datos del formulario no son válidos." }, { status: 400 });
  }
  const parsed = userSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Revisa los datos de la cuenta." }, { status: 400 });
  }

  const phoneEmail = getPhoneLoginEmail(parsed.data.phone);
  if (!phoneEmail) return NextResponse.json({ error: "Escribe un teléfono válido para iniciar sesión." }, { status: 400 });

  const phoneCheck = await phoneAlreadyInUse(authorization.adminClient, parsed.data.phone);
  if (phoneCheck.error) {
    return NextResponse.json({ error: phoneCheck.error }, { status: phoneCheck.error.startsWith("Ya existe") ? 409 : 503 });
  }

  const { data: created, error: createError } = await authorization.adminClient.auth.admin.createUser({
    email: phoneEmail,
    password: parsed.data.password,
    email_confirm: true,
    user_metadata: { full_name: parsed.data.fullName, phone: parsed.data.phone },
  });
  if (createError) {
    if (/already registered|already been registered/i.test(createError.message)) {
      return NextResponse.json({ error: "Ya existe una cuenta con ese teléfono." }, { status: 409 });
    }
    return NextResponse.json({ error: "No pudimos crear la cuenta. Revisa los datos e inténtalo otra vez." }, { status: 400 });
  }
  if (!created.user) return NextResponse.json({ error: "Supabase no confirmó la creación de la cuenta." }, { status: 502 });

  const { data: createdProfile, error: profileError } = await authorization.adminClient
    .from("profiles")
    .update({ full_name: parsed.data.fullName, phone: parsed.data.phone, role: parsed.data.role })
    .eq("id", created.user.id)
    .select("id")
    .maybeSingle();

  if (profileError || !createdProfile) {
    const { error: cleanupError } = await authorization.adminClient.auth.admin.deleteUser(created.user.id);
    return NextResponse.json({
      error: cleanupError
        ? "La cuenta se creó, pero no se pudo asignar el perfil. Revisa Supabase antes de volver a intentarlo."
        : "No se pudo guardar el perfil; la cuenta creada fue eliminada. Inténtalo otra vez.",
    }, { status: 500 });
  }

  return NextResponse.json({ message: "La cuenta quedó creada y puede iniciar sesión con su teléfono." }, { status: 201 });
}

export async function PATCH(request: Request) {
  const authorization = await getAuthorizedAdmin();
  if ("error" in authorization) return authorization.error;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Los datos del formulario no son válidos." }, { status: 400 });
  }
  const parsed = editSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Revisa los datos de la cuenta." }, { status: 400 });
  }
  if (parsed.data.id === authorization.user.id && parsed.data.role !== "admin") {
    return NextResponse.json({ error: "No puedes quitarte tu propio acceso de administrador." }, { status: 400 });
  }
  if (parsed.data.password && parsed.data.password.length < 8) {
    return NextResponse.json({ error: "Usa al menos 8 caracteres para cambiar la contraseña." }, { status: 400 });
  }
  if (!getPhoneLoginEmail(parsed.data.phone)) {
    return NextResponse.json({ error: "Escribe un teléfono válido para iniciar sesión." }, { status: 400 });
  }

  const { data: target, error: targetError } = await authorization.adminClient
    .from("profiles")
    .select("id,role,full_name,phone")
    .eq("id", parsed.data.id)
    .maybeSingle();
  if (targetError) return NextResponse.json({ error: "No pudimos cargar esa cuenta." }, { status: 500 });
  if (!target) return NextResponse.json({ error: "La cuenta ya no existe." }, { status: 404 });

  const existingPhoneLogin = getPhoneLoginEmail(target.phone);
  const requestedPhoneLogin = getPhoneLoginEmail(parsed.data.phone);
  if (existingPhoneLogin !== requestedPhoneLogin) {
    const phoneCheck = await phoneAlreadyInUse(authorization.adminClient, parsed.data.phone, target.id);
    if (phoneCheck.error) {
      return NextResponse.json({ error: phoneCheck.error }, { status: phoneCheck.error.startsWith("Ya existe") ? 409 : 503 });
    }
  }

  if (target.role === "admin" && parsed.data.role !== "admin") {
    const { count, error: countError } = await authorization.adminClient
      .from("profiles")
      .select("id", { count: "exact", head: true })
      .eq("role", "admin");
    if (countError) return NextResponse.json({ error: "No pudimos comprobar los administradores actuales." }, { status: 500 });
    if ((count ?? 0) <= 1) return NextResponse.json({ error: "No puedes quitar el último acceso de administrador." }, { status: 409 });
  }

  const { data: authRecord, error: authLookupError } = await authorization.adminClient.auth.admin.getUserById(target.id);
  if (authLookupError || !authRecord.user) return NextResponse.json({ error: "No pudimos cargar la cuenta de autenticación." }, { status: 500 });
  const previousMetadata = authRecord.user.user_metadata ?? {};
  const updatedMetadata = { ...previousMetadata, full_name: parsed.data.fullName, phone: parsed.data.phone };
  const authUpdate: { user_metadata: Record<string, unknown>; password?: string } = { user_metadata: updatedMetadata };
  if (parsed.data.password) authUpdate.password = parsed.data.password;

  const { error: profileUpdateError } = await authorization.adminClient
    .from("profiles")
    .update({ full_name: parsed.data.fullName, phone: parsed.data.phone, role: parsed.data.role })
    .eq("id", target.id);
  if (profileUpdateError) return NextResponse.json({ error: "No pudimos guardar el perfil de la cuenta." }, { status: 500 });

  const { error: authUpdateError } = await authorization.adminClient.auth.admin.updateUserById(target.id, authUpdate);
  if (authUpdateError) {
    const { error: rollbackError } = await authorization.adminClient
      .from("profiles")
      .update({ full_name: target.full_name, phone: target.phone, role: target.role })
      .eq("id", target.id);
    return NextResponse.json({
      error: rollbackError
        ? "No se pudieron actualizar los datos de acceso y tampoco restaurar el perfil. Revisa la cuenta antes de volver a intentarlo."
        : "No pudimos actualizar los datos de acceso; se restauró el perfil anterior.",
    }, { status: 400 });
  }

  return NextResponse.json({ message: "La cuenta quedó actualizada." });
}

export async function DELETE(request: Request) {
  const authorization = await getAuthorizedAdmin();
  if ("error" in authorization) return authorization.error;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Los datos de la solicitud no son válidos." }, { status: 400 });
  }
  const parsed = z.object({ id: z.string().uuid() }).safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "Selecciona una cuenta válida." }, { status: 400 });
  if (parsed.data.id === authorization.user.id) {
    return NextResponse.json({ error: "No puedes borrar la cuenta con la que tienes abierta esta sesión." }, { status: 400 });
  }

  const { data: target, error: targetError } = await authorization.adminClient
    .from("profiles")
    .select("id,role")
    .eq("id", parsed.data.id)
    .maybeSingle();
  if (targetError) return NextResponse.json({ error: "No pudimos cargar esa cuenta." }, { status: 500 });
  if (!target) return NextResponse.json({ error: "La cuenta ya no existe." }, { status: 404 });

  if (target.role === "admin") {
    const { count, error: countError } = await authorization.adminClient
      .from("profiles")
      .select("id", { count: "exact", head: true })
      .eq("role", "admin");
    if (countError) return NextResponse.json({ error: "No pudimos comprobar los administradores actuales." }, { status: 500 });
    if ((count ?? 0) <= 1) return NextResponse.json({ error: "No puedes borrar el último administrador." }, { status: 409 });
  }

  const { error: deleteError } = await authorization.adminClient.auth.admin.deleteUser(target.id);
  if (deleteError) return NextResponse.json({ error: "No pudimos borrar la cuenta. Inténtalo de nuevo." }, { status: 500 });
  return NextResponse.json({ message: "La cuenta y sus datos asociados fueron eliminados." });
}
