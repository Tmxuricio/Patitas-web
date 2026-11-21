# Patitas — sesiones persistentes en PostgreSQL

Esta actualización sustituye el almacenamiento de sesiones en memoria por la tabla `patitas_sesiones` en Neon PostgreSQL.

## Archivos
- `server.js`: versión actualizada del servidor; usa `pool` exportado por `db.js`.
- `schema.sql`: añade la definición de `patitas_sesiones` al esquema documentado.
- `.env.example`: plantilla SIN secretos. No sustituye el `.env` real.

## Instalación
1. Haz una copia de seguridad de tu proyecto actual.
2. Detén el servidor con Ctrl+C.
3. Reemplaza únicamente `server.js` por el incluido en este paquete.
4. Puedes conservar el `schema.sql` actualizado para documentar el esquema. No hace falta ejecutarlo manualmente: `server.js` crea la tabla e índices al iniciar.
5. No reemplaces `db.js`, `package.json`, `package-lock.json`, `.env`, los JSON ni `uploads`.
6. Comprueba y arranca:

   ```bash
   node --check server.js
   npm start
   ```

7. Inicia sesión nuevamente una vez. Las cookies de la versión anterior estaban en memoria y dejarán de ser válidas tras el cambio.
8. Comprueba `/healthz`, inicia sesión y recarga `panel-adoptante.html` o `panel-refugio.html`.
9. Para probar persistencia: con sesión iniciada, detén y vuelve a iniciar `npm start`; al recargar el panel, la sesión debe seguir vigente (si no han pasado 8 horas ni se ha borrado la cookie).

## Cómo funciona
- El navegador conserva un token aleatorio en una cookie `HttpOnly`, `SameSite=Lax` y `Path=/`.
- PostgreSQL guarda únicamente el hash SHA-256 del token, el identificador del usuario y la expiración.
- La sesión dura 8 horas.
- En `NODE_ENV=production`, la cookie añade `Secure` y solo viajará por HTTPS.
- Las sesiones vencidas se limpian al arrancar y al crear una sesión nueva.

## Seguridad
- No incluyas `.env` en ZIP, Git ni capturas.
- Configura `NODE_ENV=production` en el entorno de despliegue HTTPS.
- Antes del despliegue, rota las credenciales de Neon y Cloudinary si el `.env` fue compartido fuera de tu equipo.
- Este cambio hace persistentes las sesiones, pero no sustituye una revisión de CSRF, límites de intentos de login, políticas de respaldo ni la configuración de producción.
