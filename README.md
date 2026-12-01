# TimeTuck

Agenda personal en español para planificar el día y consultar la semana. Incluye eventos con horario, bloques de día completo y tareas con vencimiento. La primera visita abre una agenda de ejemplo con fechas relativas al día actual en Madrid. Los cambios se guardan en el navegador.

## Desarrollo local

Usa Node.js 22.13 o posterior y npm. Desde la raíz del proyecto, ejecuta:

```sh
npm ci
npm run dev
```

Abre la dirección que indique Next.js. La compilación usa Space Grotesk y JetBrains Mono mediante `next/font/google`. La primera compilación puede necesitar acceso a Google Fonts. Next.js sirve los archivos de fuente junto con la aplicación.

## Uso

- Cambia entre **Hoy** y **Semana**. Las flechas avanzan por día o semana. **Hoy** en el control de fecha vuelve al día actual de la zona seleccionada. El icono de calendario permite escribir una fecha exacta.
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

Una implementación de servidor podría resolver la identidad mediante Auth y persistir los elementos en PostgreSQL. Las columnas de día civil y de instante necesitarían tipos distintos (`date` y `timestamptz`) y la zona IANA seguiría siendo explícita. Redis podría cachear las proyecciones por usuario, intervalo, zona y revisión de agenda. El modelo de calendario se reutilizaría en el servidor.

## Verificación

```sh
npm test
npx tsc --noEmit
npx eslint src
npm run build
```

Las pruebas usan `node:test` y fechas inyectadas. Cubren las cinco zonas de la interfaz, las transiciones DST, el cruce de medianoche, los límites exclusivos, la ordenación, las proyecciones diaria y semanal, la reprogramación y la recuperación de datos corruptos. La compilación de producción genera la salida standalone que consume el Dockerfile.
