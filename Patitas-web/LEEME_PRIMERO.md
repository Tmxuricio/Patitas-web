# Patitas — versión actualizada

Esta versión contiene las últimas mejoras funcionales acordadas. Lee primero este archivo antes de ejecutar el proyecto.

## Novedades

- Apoyo voluntario para refugios: cada refugio puede publicar instrucciones para coordinar donaciones o entrega de artículos, desde su panel.
- Productos por mascota: el refugio puede registrar hasta 8 artículos sugeridos o disponibles por mascota al publicar o editar su ficha. En el catálogo se muestran también sugerencias automáticas según especie, edad y pelaje.
- Al seleccionar una mascota para adoptar, también aparece la opción «¿Cómo quisieras apoyar al refugio?» con medios de contacto disponibles.
- Fotografía ampliada: al seleccionar la foto principal se abre un visor con imagen, descripción y datos de la mascota. Se cierra con X, clic fuera o Escape.
- Edad entera: se conservan los controles de años y meses enteros y la validación del servidor.
- Se conserva la arquitectura: Node.js + Express, Neon PostgreSQL, Cloudinary y Render. No se agregaron dependencias ni cambios al esquema SQL.

## Sin pagos en línea

Patitas no procesa donaciones ni vende productos dentro del sitio. No hay carrito, checkout, conexión bancaria ni captura de tarjetas. El contacto y la coordinación del apoyo se hacen directamente con el refugio.

## Configuración local

1. Instala Node.js 22.
2. Copia `.env.example` a `.env`.
3. Completa `DATABASE_URL` y las tres variables de Cloudinary con tus credenciales. No uses credenciales de otra persona ni compartas `.env`.
4. En Terminal, dentro de la carpeta del proyecto, ejecuta:
   ```bash
   npm install
   npm run check
   npm start
   ```
5. Abre `http://localhost:3000`.

## Pruebas recomendadas

1. Inicia sesión como refugio y captura las instrucciones de apoyo; guarda y vuelve a cargar el panel.
2. Publica una mascota y agrega algunos productos separados por coma.
3. Abre el catálogo, comprueba las sugerencias y abre el detalle de adopción; revisa el enlace de contacto y la opción de apoyo.
4. Haz clic en la imagen principal y prueba el visor en computadora y celular.
5. Edita la ficha y cambia los productos. Verifica que se actualicen en el catálogo.
6. Comprueba que los campos de edad solo acepten años y meses enteros.

## Base de datos y despliegue

El proyecto usa Neon a través de `DATABASE_URL`; no lee los JSON de respaldo como fuente de datos. No se ejecuta ninguna migración automática en esta versión. Aun así, las pruebas de publicación, edición y contacto escriben en la base indicada por `.env`: usa una base de pruebas o registros controlados antes de validar producción.

Cuando las pruebas locales estén completas, realiza commit/push a GitHub y confirma el despliegue en Render. Esta carpeta no se ha desplegado automáticamente.

## Seguridad de archivos

El paquete omite `.env`, `.git`, `node_modules`, archivos JSON de respaldo con datos de usuarios/refugios/solicitudes y archivos de sistema. Se conserva `uploads/` porque algunas fotos antiguas todavía pueden usar rutas locales `/uploads/`. Los datos principales se consultan desde Neon.
