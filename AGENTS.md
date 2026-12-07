# Instrucciones del proyecto

## Commit y pull request al cerrar un bloque de trabajo

Al cerrar un bloque de trabajo autorizado, revisa el diff y ejecuta las comprobaciones pertinentes. Si hay cambios del bloque, crea un commit local descriptivo en la rama de trabajo con solo los cambios del encargo. Conserva intactos los cambios previos o ajenos.

La sesión principal se encarga de publicar el bloque en GitHub. Sube únicamente la rama de trabajo y abre un pull request (PR) en borrador o actualiza el PR abierto de esa misma rama. Verifica que el SHA del último commit del PR coincide con el del commit local del bloque y comunica ese SHA y el enlace del PR. Respeta las restricciones de publicación del encargo. Evita abrir PRs sin cambios respecto a la rama base.

Si la rama contiene cambios ajenos al encargo, GitHub rechaza el push o el PR anterior de la rama ya está fusionado, preserva el trabajo y resuelve el alcance de la rama y del PR antes de publicar. Nunca fuerces el push. Fusionar o desplegar requiere autorización expresa y vigente.

Los agentes delegados entregan su commit local al coordinador. La sesión principal integra los subbloques del mismo encargo y publica el resultado en un único PR.
