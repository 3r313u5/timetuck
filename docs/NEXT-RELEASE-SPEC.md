# TimeTuck · Planificación y seguimiento del tiempo

Estado: alcance de producto acordado. El contrato técnico se revisará antes de implementar. Estimación inicial: 4–6 jornadas de implementación y verificación.

## Disponibilidad, reservas y bandeja

- Contar por defecto todos los calendarios activos. Cada usuario puede excluir calendarios del cálculo y mantenerlos visibles. Solo ocupan tiempo los eventos marcados como ocupados, incluidos los de día completo.
- Usar una franja habitual con ajustes puntuales por búsqueda. Mostrar alternativas en el lienzo y permitir reservar un bloque independiente o vinculado a una tarea.
- Distinguir la planificación del vencimiento. Cada tarea puede tener varios bloques y moverlos conserva su vencimiento. Proponer un reparto automático entre huecos si hace falta, con un mínimo predeterminado de 25 minutos por bloque ajustable en cada búsqueda.
- Mostrar en la bandeja el trabajo pendiente de planificar, incluidas las tareas con reserva parcial. Una tarea estimada en 90 minutos con 30 reservados muestra 60 pendientes.

## Replanificación

- Las reservas nuevas son flexibles y el usuario puede fijarlas. La propuesta solo mueve reservas flexibles de TimeTuck. Respeta las reservas fijas, los demás compromisos y los vencimientos.
- Ante un solapamiento, priorizar las tareas que vencen antes. Se puede proponer mover una reserva flexible que ya ocupaba un hueco si así cabe una tarea más urgente. Buscar dentro del día y hasta 14 días desde el día que se está recomponiendo.
- Si una tarea no cabe antes de vencer, señalarlo y ofrecer el primer hueco posterior como opción manual. Puede haber propuestas parciales.
- Mostrar el antes y el después y permitir confirmar cambios concretos. Al confirmar, volver a comprobar la disponibilidad, aplicar los cambios que siguen cabiendo y ofrecer alternativas para los afectados.

## Google Calendar

- Guardar las reservas en TimeTuck. Publicarlas solo por acción del usuario, en un calendario escribible, con el título real. Mostrar que un cambio confirmado en un bloque vinculado también afecta a Google.
- Mantener la identidad del vínculo. Propagar movimientos y borrados en ambos sentidos. Borrar una reserva de tarea deja la tarea disponible y actualiza los minutos pendientes de planificar. Si las dos partes cambian de manera incompatible, mostrar ambas versiones y pedir que el usuario elija.
- Conservar el estado pendiente ante fallos temporales y reintentar sin duplicar eventos ni perder cambios confirmados. Ante un conflicto, pedir resolución.
- Mostrar por calendario la última actualización, los errores y los cambios pendientes o en conflicto. Si falla la actualización de un calendario que cuenta para la disponibilidad, avisar y permitir reservas con los últimos datos. Señalar los solapamientos que se descubran al recuperar la sincronización.

## Tiempo dedicado y sugerencias

- Permitir iniciar y pausar el temporizador y corregir el total al terminar. Mantener un solo temporizador en marcha por cuenta, incluso entre pestañas y dispositivos. Iniciar otro pausa el anterior y conserva su tiempo acumulado.
- Si un temporizador sigue en marcha al día siguiente, conservar la medición y pedir confirmación o corrección antes de contabilizarla. Permitir registrar manualmente el tiempo al cerrar un bloque.
- La radiografía semanal compara tiempo reservado y dedicado por ámbito y muestra las tareas que vencen esa semana y siguen sin bloque.
- Proponer una duración cuando haya al menos tres registros finalizados con el mismo título y categoría. El usuario puede confirmarla o ajustarla antes de buscar huecos.

## Acceso, verificación y límites

- La demo sin cuenta permite reservar, replanificar y usar el temporizador con la agenda de ejemplo y persistencia en el navegador. Los datos de cuentas registradas deben seguir aislados por cuenta.
- El cierre requiere pruebas locales focales para disponibilidad, reparto, vencimientos, confirmación concurrente, sincronización, temporizador, sugerencias y demo. Completar un recorrido con una cuenta y un calendario de Google de prueba cuando su uso esté autorizado.
- Quedan fuera Notion, el asistente conversacional y la voz.
