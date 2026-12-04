# TimeTuck · Especificación Base del Proyecto

> El alcance acordado para la próxima versión está en [Planificación y seguimiento del tiempo](NEXT-RELEASE-SPEC.md).

> **Estado:** Fase 0 cerrada y decisiones base fijadas para empezar la construcción por etapas: primero modelo canónico, autenticación, PostgreSQL/Redis, conectores y asistente por voz; después, diseño e integración completa de la interfaz definitiva (*Lienzo elástico*).

---

## 1. Visión y propósito

**TimeTuck** es una agenda personal inteligente orientada a resolver la fragmentación diaria entre calendarios, tareas y bloques de tiempo. Une en una sola superficie:

1. **Una vista diaria y semanal ultra clara (*Hoy · Lienzo elástico*)**, donde el día actual destaca sin ruido visual.
2. **Unificado multicuenta y multiplataforma** (Google Calendar y bases de datos de Notion visibles en Notion Calendar).
3. **Categorización por ámbitos de vida** (**Profesional**, **Personal**, **Tiempo libre** y categorías propias) para medir equilibrio y priorizar con precisión.
4. **Un asistente virtual visual con entrada por voz desde el inicio**, pensado para consultar y planificar con tarjetas interactivas en pantalla.
5. **Arquitectura multiusuario con aislamiento estricto y Modo Desarrollador**, de modo que puedas usar TimeTuck con tus propias cuentas en vivo mientras cualquier otro usuario o reclutador entra en un espacio completamente limpio e independiente.

---

## 2. Pilares funcionales

### 2.1 Vista «Hoy» y navegación temporal (inspirada en el *Lienzo elástico* del calendario previo)

Hereda las decisiones de interacción validadas en la exploración del calendario previo y el núcleo temporal determinista actual de `TimeTuck`:

- **`Hoy` siempre destacado sin duplicación:** dentro de la banda semanal integrada, **Hoy** ocupa por defecto la **3.ª posición** en tamaño ampliado y nunca se duplica entre los días móviles.
- **Segundo día ampliable en paralelo:** al seleccionar otro día, este crece hasta igualar el tamaño de `Hoy` para comparar o planificar dos días a la vez; hacer clic fuera o pulsar `Escape` recoge la selección.
- **Desplazamiento preciso sin selecciones accidentales:** mover la banda temporal (rueda, arrastre o controles) recorre fechas de forma continua, diferenciando navegar de seleccionar.
- **Días compactos limpios:** los días no ampliados muestran únicamente su fecha y marcas visuales de actividad/categoría (sin títulos ni horas), evitando sobrecarga visual.
- **Semántica temporal estricta (heredada de `calendar-model`):**
  - Diferenciación explícita entre **día civil** (`YYYY-MM-DD`, estable al cambiar de zona horaria) e **instante exacto** en zona IANA (`UTC`/`Z` proyectado con `Intl.DateTimeFormat`).
  - Validación estricta de horario de verano (**DST**): rechazo explícito de horas inexistentes (salto de primavera) o ambiguas (repetición de otoño), sin conjeturas silenciosas.
  - Intervalos con límite superior exclusivo (`endExclusive`), niveles de **certeza** (`confirmado`, `previsto`, `tentativo`) y **vencimientos** (`deadline`) mostrados sin duplicar el elemento cuando coinciden en fecha.

---

### 2.2 Asistente virtual visual y voz desde el inicio

El asistente es una pieza central de la experiencia, accesible al instante desde cualquier parte de la aplicación (texto y voz):

- **Qué es la «confirmación en 1 clic»:** todas las consultas de lectura (*«¿qué tengo esta tarde?»*, *«¿dónde me cabe una sesión de 45 min?»*, *«¿cómo voy de equilibrio semanal?»*) se responden al instante sin pedir nada. En cambio, cuando le pides **crear, mover o borrar un evento real** sincronizado con Google Calendar o Notion, el asistente muestra primero una **tarjeta de vista previa** (`Confirmar` / `Ajustar` / `Cancelar`) para evitar que un audio mal entendido o una ambigüedad modifique o borre citas reales sin revisión; cada usuario podrá además elegir en sus ajustes si las tareas internas se crean directo o también pasan por vista previa.
- **Velocidad en dos carriles:**
  - *Carril determinista instantáneo (sin coste LLM)*: consultas frecuentes respaldadas por caché en `redis-shared` y consultas directas en `postgres-shared`.
  - *Carril agéntico con herramientas tipadas*: lenguaje natural complejo, replanificación de varios bloques, clasificación asistida y resúmenes visuales.
- **Salida visual rica (UI generativa / tarjetas interactivas):**
  - **Tarjetas de huecos libres:** franjas horarias clicables para agendar directo.
  - **Mini-timeline de conflictos:** visualización de solapamientos y transiciones entre categorías.
  - **Balance visual de carga:** reparto de horas por categoría (*Profesional*, *Personal*, *Tiempo libre*).
  - **Tarjetas de propuesta de cambio:** antes/después claro antes de confirmar.

#### Arquitectura progresiva de voz (desde el primer día de Fase 3)
- **Nivel 1 — Voz por turnos desde el inicio (recomendado para arrancar rápido y estable):**
  - Botón de micrófono (*pulsar para hablar* / nota de voz) enviado directamente a **Gemini multimodal** (entiende audio nativo en español junto con el contexto de la agenda, sin depender de un segundo servicio de transcripción).
  - La respuesta combina **tarjetas visuales en pantalla + voz hablada** mediante una interfaz desacoplada (`VoiceSynthesizer`) con dos implementaciones intercambiables:
    - **Motor estándar / Gemini TTS** por defecto (incluido para usuarios generales).
    - **Adaptador de voz clonada enchufable** (p. ej. ElevenLabs o motor propio autoalojado), reservable por flag del **Modo Desarrollador** para proteger tu cuota/factura.
- **Nivel 2 — Conversación en tiempo real (evolución sin reescritura):** cuando quieras habilitar modo manos libres continuo, se conecta **Gemini Live API** sobre exactamente las mismas herramientas tipadas y tarjetas visuales ya construidas en Nivel 1.

---

### 2.3 Integración y unificación de calendarios externos

Todos los proveedores implementan un contrato común **`CalendarConnector`** para compartir deduplicación, colas y reglas de categorización:

| Proveedor y orden | Estrategia técnica | Dirección | Nota práctica |
|---|---|---|---|
| **Google Calendar** *(Fase 2A — prioritario)* | OAuth 2.0 + sincronización incremental (`syncToken`) + canales push (`watch` / webhooks HTTPS) + respaldo en cola Redis | **Bidireccional** | **Nota OAuth Google:** en modo *Testing* de Google Cloud Console funciona de inmediato hasta para **100 cuentas de prueba autorizadas** (perfecto para tus cuentas personales). Para que cualquier visitante desconocido enlace su propio Google Calendar hará falta pasar la verificación de scopes de Google; mientras tanto entran limpios con cuenta normal o modo demo |
| **Notion Databases API** *(Fase 2B — acoplado enseguida sobre `CalendarConnector`)* | OAuth / integración Notion sobre bases de datos con propiedad `Date` elegidas por el usuario | **Bidireccional** | **Nota Notion Calendar:** Notion Calendar no expone API pública propia; muestra Google Calendar y BDs de Notion. Al integrar ambos quedan cubiertos todos sus orígenes sin duplicar eventos que vengan de Google |
| **Otros (futuro)** | Feeds `.ics` / CalDAV | Lectura / bidireccional | Sobre el mismo `CalendarConnector` |

#### Reglas de unificación y conflictos
- **Modelo canónico único en `postgres-shared`:** todo evento o tarea se normaliza en `agenda_items` con `source_id`, `external_id`, `external_etag` y `external_updated_at`.
- **Conflictos concurrentes:** comparación de `etag` / versión antes de aplicar cambios externos; si el calendario remoto cambió mientras había una edición pendiente, se muestra conflicto en pantalla sin pisar datos silenciosamente.

---

### 2.4 Categorías de vida y organización precisa

- **Categorías base por defecto:** **Profesional**, **Personal**, **Tiempo libre**.
- **Personalización:** nuevas categorías/subcategorías con color semántico AA garantizado en tema oscuro y claro, icono y meta semanal opcional.
- **Motor automático en 3 niveles:**
  1. **Por calendario/BD conectado** (p. ej., calendario laboral → *Profesional*).
  2. **Por reglas deterministas** (< 2 ms sin LLM: palabras clave o prefijos sobre el título o el origen; las reglas por asistente llegan con los conectores de la Fase 2).
  3. **Corrección manual en 1 clic y sugerencias del asistente** sobre elementos «Sin clasificar».

---

### 2.5 Multiusuario, aislamiento y Modo Desarrollador

- **Aislamiento total por `user_id`:** toda consulta, caché en Redis, token OAuth cifrado y tabla en PostgreSQL está estrictamente acotada al usuario autenticado. Tus calendarios y datos personales nunca son accesibles por otros usuarios ni por visitantes del portfolio, que siempre entran en un entorno vacío (con opción de probar un dataset ficticio aislado).
- **Roles (`user` | `developer`):** el rol `developer` es exclusivo de la cuenta propietaria. Como el correo no se verifica, coincidir con `TIMETUCK_OWNER_EMAIL` no basta: el registro de esa dirección exige además el código de activación `TIMETUCK_OWNER_SECRET` (al menos 16 caracteres y 8 distintos), comparado en tiempo constante. Ambas variables viven solo en el entorno de Coolify, nunca en el código.
  - Sin código, o si `TIMETUCK_OWNER_SECRET` falta o es débil, registrar esa dirección responde `403 owner_secret_required`.
  - Ninguna cuenta asciende de forma automática al iniciar sesión, ni desde el Panel de Desarrollador (`403 owner_exclusive`).
  - Si `TIMETUCK_OWNER_EMAIL` cambia, la cuenta que conservaba el rol pasa a `user` con nivel `standard` en su siguiente petición.
- **Sesiones:** cada petición autenticada se valida contra PostgreSQL, sin caché de sesión. Desactivar una cuenta o revocar una sesión surte efecto de inmediato en todas las réplicas. Redis queda para la caché de agenda (`timetuck:agenda:<userId>`) y el límite de intentos (`timetuck:rate:*`), que sigue contando en memoria si Redis cae.
- **Pestañas:** los cambios de sesión se propagan entre pestañas y cada escritura declara su cuenta con la cabecera `X-TimeTuck-User`. Si no coincide con la cuenta de la cookie, el servidor responde `409 session_mismatch` sin modificar datos.
- **Panel de Desarrollador (exclusivo para `role === "developer"`):**
  - **Gestión de usuarios y límites:** listado de cuentas registradas, activar/desactivar acceso y **cuotas de uso de IA y voz** por usuario (protege tu consumo de Gemini / TTS en una demo pública).
  - **Inspector en vivo:** historial reciente de `sync_logs`, estado de colas/caché en `redis-shared`, latencias y llamadas de herramientas del asistente.
  - **Flags experimentales por rol/usuario:** activar funciones avanzadas (como **voz clonada**, proveedores externos en pruebas o modo Live) solo para tu cuenta mientras maduran.

---

## 3. Arquitectura técnica (sobre infraestructura ya operativa)

TimeTuck corre sobre tu servidor **Oracle Cloud ARM64** en `https://timetuck.51.170.62.89.sslip.io` (auto-deploy por webhook desde Coolify) usando la zona privada compartida (`0` puertos públicos de bases de datos):

```mermaid
flowchart LR
  User["Usuario Web y Móvil (HTTPS)"] --> Proxy["Traefik HTTPS (timetuck.51.170.62.89.sslip.io)"]
  Proxy --> App["Next.js App (Lienzo elástico + Asistente + Panel Dev)"]
  App --> Auth["Auth Multiusuario y Roles (developer / user)"]
  App --> Cache["redis-shared (Valkey 9 - caché Hoy, colas sync, locks, rate-limit)"]
  App --> DB["postgres-shared (PostgreSQL 18 - esquema timetuck)"]
  App --> Voice["Módulo Voz (Audio nativo Gemini + VoiceSynthesizer estándar o clonado)"]
  Voice --> Assistant["Motor Asistente (Carril rápido + LLM Tools tipadas)"]
  Assistant --> DB
  Cache --> SyncWorker["Workers CalendarConnector"]
  SyncWorker --> GCal["Google Calendar API (Fase 2A)"]
  SyncWorker --> Notion["Notion Databases API (Fase 2B)"]
  SyncWorker --> DB
```

### Seguridad y credenciales
- Tokens OAuth de Google/Notion cifrados en reposo en PostgreSQL (`AES-256-GCM`) con clave maestra inyectada únicamente como variable de entorno en Coolify.
- `postgres-shared` (`postgres:18-alpine`) y `redis-shared` (`valkey/valkey:9-alpine`) aislados en red Docker interna `coolify`.

---

## 4. Modelo de datos conceptual

| Entidad | Responsabilidad principal | Campos clave |
|---|---|---|
| `users` | Identidad, rol y preferencias | `id`, `email`, `role`, `default_zone`, `theme`, `confirm_external_writes`, `ai_quota_tier`, `voice_provider_pref`, `is_active`, `created_at` |
| `life_categories` | Ámbitos de vida por usuario | `id`, `user_id`, `slug`, `label`, `color_token`, `icon`, `is_default`, `sort_order` |
| `calendar_connections` | Cuenta OAuth conectada cifrada | `id`, `user_id`, `provider`, `encrypted_tokens`, `scopes`, `status`, `last_error` |
| `calendar_sources` | Calendario o BD de Notion concreta | `id`, `connection_id`, `external_id`, `name`, `sync_cursor`, `default_category_id`, `sync_mode`, `watch_expiry` |
| `agenda_items` | Modelo canónico unificado (evento, tarea, bloque) | `id`, `user_id`, `source_id`, `external_id`, `external_etag`, `kind`, `title`, `status`, `certainty`, `category_id`, `category_locked`, `schedule_kind`, `start_at`, `end_exclusive`, `civil_day`, `civil_end_exclusive`, `deadline`, `source_zone` |
| `category_rules` | Reglas deterministas de categorización | `id`, `user_id`, `category_id`, `match_field`, `pattern`, `priority` |
| `sync_logs` | Auditoría y diagnóstico (visible en Panel Dev) | `id`, `user_id`, `source_id`, `direction`, `items_changed`, `status`, `error_summary`, `created_at` |
| `assistant_turns` | Historial acotado, tarjetas y propuestas pendientes | `id`, `user_id`, `thread_id`, `input_mode`, `role`, `content`, `visual_cards_json`, `pending_action_json`, `status` |

---

## 5. Hoja de ruta y estimaciones por fase

| Fase | Objetivo | Estimación orientativa | Criterio de cierre |
|---|---|---|---|
| **Fase 0 · Especificación** | Fijar requisitos, arquitectura y decisiones | **Completada** | Documento aprobado |
| **Fase 1 · Fundación (Auth + PostgreSQL + Categorías + Panel Dev)** | Base multiusuario aislada en `postgres-shared` y `redis-shared` | **Completada y desplegada** | Registro/login limpio, `Modo Desarrollador` activo solo para `TIMETUCK_OWNER_EMAIL` activado con `TIMETUCK_OWNER_SECRET` y CRUD multiusuario verificado |
| **Fase 2 · Conectores (`2A` Google → `2B` Notion)** | Sincronización bidireccional sobre `CalendarConnector` | **2A:** ~1,5–2 h · **2B:** ~1–1,5 h | Eventos de Google Calendar y BDs de Notion sincronizados sin duplicados y con detección de conflictos |
| **Fase 3 · Asistente Visual + Voz** | Consultas rápidas + audio Gemini + `VoiceSynthesizer` + tarjetas | **Nivel 1 (turnos + TTS):** ~1,5–2 h · **Nivel 2 (Live API + voz clonada):** ~1 h extra | Notas de voz en español devuelven tarjetas visuales + audio y crean/editan eventos tras confirmación en 1 clic |
| **Fase 4 · Interfaz Definitiva (*Lienzo elástico*)** | Unificar vista Hoy inspirada en la vista Hoy anterior + asistente + móvil/desktop | ~2–3 h | Cero errores consola/hidratación, 0 desbordamiento `390×844`, contraste AA en Oscuro/Claro y auditoría cruzada |

---

## 6. Decisiones cerradas en Fase 0

| # | Decisión | Acuerdo fijado |
|---|---|---|
| **D1** | **Orden de conectores** | Priorizar **Google Calendar (`2A`)** y añadir **Notion Databases API (`2B`)** justo detrás sobre el mismo contrato `CalendarConnector` |
| **D2** | **Usuarios y Modo Desarrollador** | Sistema multiusuario estrictamente aislado por `user_id` para que cada visitante entre limpio, más **Panel de Desarrollador** exclusivo (`TIMETUCK_OWNER_EMAIL` + `TIMETUCK_OWNER_SECRET`) para gestionar usuarios, cuotas y flags experimentales mientras usas tus propias cuentas en privado |
| **D3** | **Confirmación de escritura** | Lectura instantánea sin fricción; escrituras que afecten a calendarios externos muestran tarjeta de vista previa confirmable en 1 clic (configurable para tareas internas) |
| **D4** | **Voz desde el inicio** | Entrada y salida por voz desde Fase 3 mediante audio multimodal de Gemini + puerto `VoiceSynthesizer` intercambiable (voz estándar por defecto / voz clonada activable en Modo Desarrollador), ampliable a Gemini Live API en Nivel 2 |

---

## 6B. Decisiones cerradas de Fase 3 (`/grill-me`)

| # | Decisión | Acuerdo fijado |
|---|---|---|
| **D5** | **Alcance de voz** | **Nivel 1 completo**: pulsar para hablar con Gemini multimodal + tarjetas visuales + respuesta hablada TTS; **Gemini Live** manos libres continuo queda para **3B** |
| **D6** | **Motor TTS y BYOK** | Cascada en 3 capas: clave **BYOK** opcional por usuario (`ElevenLabs` o `Gemini`, cifrada `AES-256-GCM` en PostgreSQL) → **Gemini TTS** del servidor con cuota → respaldo gratuito **Web Speech API** del navegador; `ElevenLabs` del servidor reservado al flag `voice_cloned_tts` (`developer`) |
| **D7** | **Superficie visual** | **Concepto 4 · Híbrido**: cápsula HUD rápida (`Ctrl/Cmd+K` o 1 toque) + **bloques fantasma** proyectados in-place dentro de la agenda + **artefacto visual desplegable** para análisis, conflictos y replanificación |
| **D8** | **Catálogo de artefactos y acciones** | 4 bloques base (radiografía/balance semanal, bloques fantasma de huecos libres, detector de conflictos, propuesta Antes/Después en 1 clic) + **replanificación en lote (*«organízame el día»*)** con casillas individuales por cambio y confirmación única |
| **D9** | **Memoria y velocidad** | Historial persistente por usuario (`assistant_turns`) + **memoria estructurada de preferencias de agenda** visible y editable por el usuario + **carril rápido determinista (< 100 ms, 0 coste LLM)** para consultas frecuentes |
| **D10** | **Audio y reproducción** | Silencioso por defecto (botón **«Escuchar»** bajo demanda) salvo cuando el usuario active el interruptor/preferencia **«Responder en voz alta»** o lo solicite explícitamente |
| **D11** | **Acceso Premium y cuotas** | El asistente IA/Voz del servidor es **función Premium** (`standard` / `unlimited` / `developer`). Visitantes anónimos y cuentas gratuitas (`demo`) prueban la experiencia visual con el carril determinista (0 coste servidor) o su propia clave BYOK; el acceso Premium se habilita desde el **Panel Dev** |

---

## 7. Próximo paso al empezar a programar (Fase 1)

1. Crear base de datos `timetuck` dentro de **`postgres-shared`** (`syawe7v4guegttkdk7wl9ze1`) e inyectar `DATABASE_URL`, `REDIS_URL`, `AUTH_SECRET`, `TIMETUCK_OWNER_EMAIL` y `TIMETUCK_OWNER_SECRET` en la configuración de TimeTuck en Coolify.
2. Implementar autenticación multiusuario, esquema SQL inicial, categorías de vida base y **Panel de Desarrollador** protegido por rol.
3. Conectar primero pruebas reales contra PostgreSQL/Redis antes de pasar a Fase 2A (Google Calendar).
