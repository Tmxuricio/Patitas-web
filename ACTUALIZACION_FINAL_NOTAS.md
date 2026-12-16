# Patitas — actualización integrada para revisión local

## Cambios de esta entrega

- Se conservó la arquitectura existente: Node.js + Express, PostgreSQL en Neon, Cloudinary y Render.
- Se agregó al panel del refugio un campo para explicar cómo recibir apoyos voluntarios. El texto se muestra públicamente y se coordina mediante WhatsApp o correo.
- Se agregaron productos sugeridos o disponibles por mascota, editables desde el formulario de publicación y desde la ficha del panel. Si no se capturan productos, Patitas propone artículos generales con base en especie, edad y pelaje.
- Se agregaron botones para consultar al refugio por productos o donaciones voluntarias. No existe checkout, carrito, cobro, integración bancaria ni captura de tarjetas.
- Al pulsar la fotografía principal del catálogo, se abre una vista ampliada con descripción y datos de la mascota. Se cierra con la X, clic fuera o tecla Escape.
- Se mantiene la edad en años y meses enteros; el servidor rechaza decimales y rangos inválidos.
- No se agregaron dependencias ni migraciones SQL. Los campos nuevos se almacenan en los JSONB existentes.

## Instalación y pruebas

1. Haz una copia de tu carpeta Patitas actual.
2. Copia los archivos de esta carpeta sobre tu proyecto, sin reemplazar tu archivo local `.env`.
3. Abre Terminal en la carpeta del proyecto y ejecuta `npm install` (no se requieren dependencias nuevas).
4. Ejecuta `npm run check` y luego `npm start`.
5. Entra como refugio, agrega instrucciones de apoyo y guarda una mascota con productos personalizados.
6. Abre el catálogo y verifica la sección de apoyo, los enlaces de contacto y la fotografía ampliada en computadora y celular.
7. Prueba publicar y editar edad con números enteros; intenta ingresar decimales y confirma que no se aceptan.

## Importante

- El ZIP de entrega omite `.env`, `.git`, `node_modules` y archivos de sistema. Conserva tu `.env` local sin compartirlo.
- El servidor puede apuntar a Neon mediante ese `.env`. Las pruebas que escriben datos podrían modificar tu base conectada. Para probar altas o cambios, usa una base de pruebas o un registro de prueba controlado.
- Esta entrega no se ha desplegado a Render ni se ha probado contra tus credenciales o base de producción.
- No subas secretos a GitHub. Como el ZIP que compartiste incluía un `.env`, cambia las credenciales que hayan quedado expuestas en ese archivo antes de compartir el proyecto.
