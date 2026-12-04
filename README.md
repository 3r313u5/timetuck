# TimeTuck

Agenda personal en español para planificar el día y consultar la semana. Incluye eventos con horario, bloques de día completo y tareas con vencimiento. La primera visita abre una agenda de ejemplo con fechas relativas al día actual en Madrid. Sin cuenta, los cambios se guardan en el navegador. Con cuenta, cada persona tiene un espacio propio y aislado en PostgreSQL con caché en Redis o Valkey.

## Instalar en el móvil

- **iPhone (Safari).** Abre TimeTuck, toca **Compartir** y elige **Añadir a pantalla de inicio**. Activa **Abrir como app web** si aparece y toca **Añadir**.
- **Android (Chrome).** Abre TimeTuck, toca el menú de tres puntos y elige **Instalar aplicación** o **Añadir a pantalla de inicio**. Confirma la instalación.

TimeTuck sigue necesitando conexión a Internet para cargar desde el icono de la pantalla de inicio.

## Desarrollo local

Usa Node.js 22.13 o posterior y npm. Desde la raíz del proyecto, ejecuta:

```sh
npm ci
npm run dev
```

Abre la dirección que indique Next.js. La compilación usa Space Grotesk y JetBrains Mono mediante `next/font/google`. La primera compilación puede necesitar acceso a Google Fonts. Next.js sirve los archivos de fuente junto con la aplicación.

## Uso

- Cambia entre **Hoy** y **Semana**. Las flechas avanzan o retroceden un día en ambas vistas. En **Semana**, la semana visible cambia al cruzar el lunes o el domingo. **Hoy** en el control de fecha vuelve al día actual de la zona seleccionada. El icono de calendario permite escribir una fecha exacta.
- En **Semana**, el lienzo elástico muestra los siete días de lunes a domingo en una misma franja: las celdas compactas muestran únicamente la fecha y marcas de actividad (sin títulos ni horas). Cuando **Hoy** pertenece a la semana visible, aparece una sola vez, destacado y con su detalle abierto; al pulsar otro día se despliega su agenda junto a Hoy y puede cerrarse volviendo a pulsar la fecha activa, con `Escape` o haciendo clic fuera del lienzo. Al navegar a otra semana se amplía un día de esa semana por defecto y puedes cambiar al que elijas; cada cabecera ampliada incluye un acceso explícito (**Día**) para abrir la vista diaria completa. En pantallas estrechas el lienzo usa desplazamiento horizontal local sin desbordar la página y respeta `prefers-reduced-motion`.
- Elige la zona horaria en la barra superior. Los eventos con hora se recolocan según su instante. El calendario mensual permite saltar a un día con actividad.
- Pulsa **Nuevo elemento** para crear un evento o una tarea. Dejar la hora vacía conserva la fecha como día civil. Una tarea puede tener además una fecha de vencimiento.
- Marca la casilla de una tarea para completarla o reabrirla. El botón de calendario de cada fila la mueve a mañana. El menú de tres puntos permite sumar tres días a su fecha de origen o elegir una fecha concreta.
- Combina el filtro de tipo con los de estado y certeza. El resumen cuenta la actividad del período completo y el progreso cuenta cada tarea una vez.
- En **Datos de la agenda** puedes reemplazar el contenido por una demo nueva o vaciarlo. Una agenda vacía permanece vacía tras recargar.

## Fechas y zonas horarias

El dominio puro vive en [calendar-model.ts](src/lib/calendar-model.ts). Cada elemento tiene identidad, título, tipo, estado y certeza. Su planificación y su vencimiento son opcionales.

| Representación | Comportamiento |
| --- | --- |
| Día civil `YYYY-MM-DD` | Mantiene su fecha al cambiar de zona. |
| Instante ISO con `Z` o desfase explícito | Se proyecta al día y hora locales con `Intl.DateTimeFormat`. |
| Intervalo con `endExclusive` | Excluye la fecha final en bloques civiles. En intervalos temporales, el último instante incluido es un milisegundo anterior al extremo final. |
| Vencimiento | Hace visible una tarea en su fecha límite incluso si estaba planificada para otro día. Si ambas fechas coinciden se muestra una sola vez. |

`wallTimeInstant` contrasta los desfases próximos y verifica que la conversión inversa reproduzca la hora introducida. Cero coincidencias indican una hora inexistente y dos indican una hora ambigua. El formulario mantiene los valores y muestra el motivo para que puedas corregir la hora.

`itemsForWeek` genera siete días civiles de lunes a domingo. Al reprogramar, `moveToDay` conserva la hora de inicio en la zona del elemento y la duración real de los intervalos temporales. En bloques civiles conserva el número de días. Si existe un vencimiento asociado, lo desplaza el mismo número de días civiles.

## Persistencia y evolución

[CalendarRepository](src/lib/storage.ts) define las operaciones de carga, actualización y reemplazo. La implementación actual valida el esquema versionado, las identidades y los valores del dominio antes de escribir en `localStorage` bajo `timetuck.v1`. El tema se guarda aparte en `timetuck.theme`.

Si el contenido es ilegible, la aplicación muestra el error y conserva el original. Al confirmar el reemplazo, guarda una copia literal bajo `timetuck.v1.recovery.<uuid>` y comprueba su lectura antes de escribir la agenda nueva. Un fallo de cuota o de permisos se muestra al usuario. Las copias se pueden consultar en el almacenamiento local de las herramientas de desarrollo del navegador.

## Cuentas, categorías y Panel Dev (Fase 1)

La aplicación funciona en dos modos. Sin sesión, o si el despliegue no tiene backend, sigue siendo la demo local de `localStorage` con las tres categorías base. Con sesión, la agenda, las categorías y las reglas se leen y escriben por la API.

- **Cuentas.** Registro e inicio de sesión con correo y contraseña. La contraseña se guarda con `scrypt` y sal aleatoria. La sesión es un token opaco en una cookie `HttpOnly` y `SameSite=Lax`, con `Secure` bajo HTTPS. La base de datos solo guarda su huella SHA-256.
- **Sesiones sin caché.** Cada petición autenticada se resuelve contra PostgreSQL. Desactivar una cuenta o cerrar una sesión surte efecto en la petición siguiente, con varias réplicas y aunque Redis esté caído.
- **Varias pestañas.** Iniciar o cerrar sesión en una pestaña actualiza las demás mediante `BroadcastChannel`, una clave de `localStorage` y una comprobación al recuperar el foco. Además, cada escritura envía la cabecera `X-TimeTuck-User` con la cuenta que la pestaña cree activa. Si la cookie ya pertenece a otra cuenta, el servidor responde `409 session_mismatch` sin tocar datos y la pestaña recarga la cuenta real.
- **Aislamiento.** Cada consulta filtra por el `user_id` autenticado. Un recurso ajeno responde 404, también al leerlo por su identificador con `GET /api/agenda/<id>`, `/api/categories/<id>` o `/api/rules/<id>`. El servidor genera los identificadores de los elementos.
- **Categorías de vida.** Cada cuenta nace con Profesional, Personal y Tiempo libre y puede crear categorías propias con seis colores que cumplen AA en ambos temas.
- **Reglas automáticas.** Clasifican los elementos nuevos sin categoría según su título o su origen (el nombre del calendario o su proveedor), por prioridad y sin distinguir mayúsculas ni tildes. La prioridad `0` es válida. Una categoría elegida a mano queda bloqueada y **Aplicar reglas** no la cambia.
- **Rol developer.** Es exclusivo de la cuenta propietaria, que ve el **Panel Dev**: estado de PostgreSQL y Redis, usuarios, cuotas diarias de IA y voz, y feature flags. El panel muestra el rol como insignia y no permite asignarlo a otras cuentas.
- **Límite de intentos.** El registro y el inicio de sesión cuentan intentos por ventana con un script atómico en Redis. Si Redis no responde, el contador sigue en la memoria del proceso y el límite se mantiene.

### Cuenta propietaria

El correo no se verifica todavía, así que coincidir con `TIMETUCK_OWNER_EMAIL` no basta para ser propietario. El registro de esa dirección exige además el código de `TIMETUCK_OWNER_SECRET`, que se escribe en **Activación de propietario (opcional)** al crear la cuenta. Sin código, o si la variable falta o es débil, el registro de esa dirección responde 403.

- Una cuenta que ya existía con ese correo y se registró sin código nunca asciende, ni al iniciar sesión ni desde el panel.
- Si cambias `TIMETUCK_OWNER_EMAIL`, la cuenta que tenía el rol developer lo pierde en su siguiente petición y pasa a `user` con el nivel de cuota estándar.

### Variables de entorno

| Variable | Uso |
| --- | --- |
| `DATABASE_URL` | Cadena de conexión de PostgreSQL. Sin ella la aplicación queda en modo demo local. |
| `DATABASE_SSL` | Opcional. `require` exige TLS verificado y `no-verify` lo acepta sin verificar. Sin valor decide `sslmode` en la cadena de conexión. |
| `REDIS_URL` | Redis o Valkey para la caché de agenda, el reflejo de cuotas y el límite de intentos. Sin ella se usa memoria del proceso. Las sesiones no se guardan en caché. |
| `AUTH_SECRET` | Secreto para cifrar credenciales con AES-256-GCM. Obligatorio en producción, con al menos 16 caracteres y 8 distintos sin contar los espacios de los extremos. El secreto local de desarrollo se rechaza en producción. |
| `TIMETUCK_OWNER_EMAIL` | Correo de la cuenta propietaria. No se escribe en el código. Por sí solo no concede el rol developer. |
| `TIMETUCK_OWNER_SECRET` | Código de activación del propietario, con las mismas exigencias que `AUTH_SECRET`. Se pide al registrar el correo anterior y se compara en tiempo constante. |
| `TIMETUCK_PGLITE_DIR` | Solo desarrollo y pruebas, sin `DATABASE_URL`. Carpeta de datos de PGlite, o `memory` para una base en memoria. |

El esquema se crea solo en el primer acceso mediante `schema_migrations`, protegido con un bloqueo consultivo de PostgreSQL. `GET /api/health` informa del estado de la base de datos y de la caché sin exponer credenciales.

Para probar el backend en local sin instalar servicios:

```sh
TIMETUCK_PGLITE_DIR=memory TIMETUCK_OWNER_EMAIL=owner@example.test TIMETUCK_OWNER_SECRET=codigo-local-de-prueba-42 npm run dev
```

Crea después la cuenta `owner@example.test` escribiendo ese código en **Activación de propietario (opcional)**.

PGlite es una dependencia de desarrollo. Se carga con una importación dinámica que el empaquetador ignora y no forma parte de la salida standalone ni de la imagen Docker.

## Verificación

```sh
npm test
npx tsc --noEmit
npx eslint src
npm run build
```

Las pruebas usan `node:test` y fechas inyectadas. Cubren las cinco zonas de la interfaz, las transiciones DST, el cruce de medianoche, los límites exclusivos, la ordenación, las proyecciones diaria y semanal, la reprogramación y la recuperación de datos corruptos. También cubren categorías, reglas, cuotas y cifrado, y una integración contra PostgreSQL real con PGlite en memoria: esquema idempotente, registro con código de propietario, exclusividad y degradación del rol developer, aislamiento entre cuentas, lectura individual, revocación inmediata de sesiones, cabecera `X-TimeTuck-User`, reglas y cuotas con respuesta 429. Los adaptadores se prueban con el cliente `ioredis` real contra un servidor RESP simulado, incluido el límite de intentos con Redis caído. La compilación de producción genera la salida standalone que consume el Dockerfile.
