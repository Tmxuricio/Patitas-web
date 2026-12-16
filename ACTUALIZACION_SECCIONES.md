ACTUALIZACION PATITAS - SECCIONES DINAMICAS

Cambios incluidos:
- Se agregaron rutas explícitas en server.js para /especiales.html, /productos.html y /donaciones.html.
- Cuidados especiales consulta /api/mascotas y /api/refugios; muestra mascotas disponibles con estadoSalud 'Condición especial' o 'En tratamiento'.
- Productos consulta las mascotas disponibles y sus productosApoyo; permite contactar al refugio por WhatsApp o correo.
- Donaciones consulta los refugios y muestra instrucciones de apoyo y contacto. No procesa pagos ni simula que una aportación fue recibida.

Instalación:
1. Haz una copia de tu carpeta actual.
2. Sustituye server.js, especiales.html, productos.html y donaciones.html por los de este paquete.
3. No sustituyas .env ni los archivos de datos/credenciales.
4. Ejecuta npm install (si ya están instaladas las dependencias no es necesario) y npm run check.
5. Ejecuta npm start y prueba /especiales.html, /productos.html y /donaciones.html.
6. Cuando funcione localmente, sube esos cuatro archivos a GitHub para que Render despliegue.

IMPORTANTE:
- No se modificó schema.sql ni se ejecutaron migraciones.
- No se agregaron registros de donación a Neon. Para mantener la transparencia, el botón de apoyo dirige al contacto del refugio; no afirma que una donación fue pagada o recibida.
- Para que un animal aparezca en Cuidados especiales debe estar disponible y tener estado de salud 'Condición especial' o 'En tratamiento'.
- Para que aparezcan productos, el refugio debe capturarlos en 'Productos sugeridos o disponibles para esta mascota' en Publicar/Editar mascota.
- El refugio debe configurar WhatsApp o correo e instrucciones en su panel.
- Este paquete excluye .env, .git, node_modules y JSON locales con información personal. Conserva tus archivos de entorno locales; nunca los subas a GitHub.
