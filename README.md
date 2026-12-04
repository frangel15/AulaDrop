# AulaDrop

AulaDrop permite crear actividades escolares, compartir enlaces de entrega y recibir archivos de los alumnos.

## Requisitos

- Node.js 22.13.0 o posterior (se utiliza el módulo SQLite integrado `node:sqlite`).
- npm.

## Instalación local

1. Descarga o clona el proyecto.
2. Abre una terminal en la carpeta del proyecto.
3. Ejecuta:

```bash
npm install
npm start
```

4. Abre `http://localhost:3000/acceso.html`.
5. En el primer inicio, crea la cuenta del profesor desde la computadora donde corre AulaDrop.

## Configurar grupos y alumnos

1. Entra al panel **Alumnos y grupos**.
2. Crea los grupos que utilizarás.
3. Genera un código de invitación para cada grupo. Puedes limitar sus usos y vigencia.
4. Comparte el código únicamente con los alumnos del grupo.
5. El alumno se registra en `/registro.html` y su solicitud queda pendiente.
6. Aprueba o rechaza la solicitud desde el panel del profesor.
7. Los alumnos aprobados entran en `/acceso.html` y consultan las actividades de su grupo.

El código identifica el grupo, pero **no aprueba automáticamente** la cuenta.

## Datos y respaldos

La carpeta `storage` contiene:

- `actividades.json`: registro de actividades y entregas.
- `auladrop.sqlite`: profesores, grupos, invitaciones, alumnos y sesiones.
- `.session-secret`: secreto local para firmar las cookies de sesión.
- Carpetas con los archivos entregados.

Realiza respaldos de **toda** la carpeta `storage` con el servidor detenido. No subas su contenido a GitHub.

## Publicación en internet

Para publicar AulaDrop fuera de la red local:

- Usa HTTPS.
- Configura una variable de entorno `SESSION_SECRET` con un secreto aleatorio largo.
- Usa almacenamiento persistente para la carpeta `storage`.
- Restringe el acceso al panel del profesor con contraseñas robustas.
- Haz respaldos y prueba restaurarlos antes de usarlo con alumnos.

No despliegues la aplicación en un servicio con sistema de archivos efímero, porque se perderían la base SQLite y las entregas.

## Comprobación

```bash
npm test
```

Este comando comprueba la sintaxis del servidor y del módulo de autenticación.
