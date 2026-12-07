# Instrucciones del proyecto

## Publicación, fusión y despliegue al cerrar un bloque de trabajo

Al cerrar un bloque de trabajo autorizado, revisa el diff y ejecuta las comprobaciones pertinentes. Si hay cambios del bloque, crea un commit local descriptivo en la rama de trabajo con solo los cambios del encargo. Conserva intactos los cambios previos o ajenos.

Para los encargos de implementación autorizados de TimeTuck, la sesión principal lleva el bloque hasta la fusión en `main` y el despliegue habitual verificado, dentro del alcance del encargo y sin pedir otra confirmación para ese flujo. Respeta las restricciones expresas y pide autorización antes de cualquier cambio de alcance en producción, datos o credenciales, o de cualquier operación de riesgo que exceda la autorización vigente.

Sube únicamente la rama de trabajo y abre un pull request (PR) contra `main` en borrador mientras trabajas, o actualiza el PR abierto de esa misma rama. Evita abrir PRs sin cambios respecto a la rama base. Si la rama contiene cambios ajenos al encargo, GitHub rechaza el push o el PR anterior ya está fusionado, preserva el trabajo y resuelve el alcance de la rama y del PR antes de continuar. Nunca fuerces el push ni eludas las protecciones del repositorio.

Comprueba que el último SHA del PR coincide con el commit validado localmente, que la base es `main` y que se cumplen los checks, las revisiones y las protecciones aplicables. Cuando estén conformes, marca el PR como listo y fusiona únicamente el SHA validado. Si falla una comprobación, cambia el SHA o aparecen requisitos al marcarlo como listo, resuelve lo que esté dentro del encargo y vuelve a comprobar antes de fusionar.

Confirma el SHA integrado en `main` y comprueba el pipeline habitual de despliegue para ese SHA. Si se dispara automáticamente, espera su resultado y reutilízalo para evitar un despliegue duplicado. Si corresponde iniciarlo, usa el procedimiento habitual autorizado. Tras el despliegue, haz una comprobación focal del servicio. Si no hay destino configurado, verifica `main` y registra que el despliegue no aplica. Comunica el enlace del PR, el SHA en `main`, el resultado del despliegue y de la verificación, o el bloqueo concreto.

Los agentes delegados entregan su commit local al coordinador y dejan las operaciones externas a la sesión principal, que integra los subbloques del mismo encargo en un único PR.
