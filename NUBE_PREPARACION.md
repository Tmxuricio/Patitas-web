# Patitas – Preparación para despliegue en la nube

Esta actualización permite configurar `PORT`, `PATITAS_DATA_DIR` y `PATITAS_UPLOADS_DIR` mediante variables de entorno. En local, al no definirlas, Patitas continúa usando la carpeta del proyecto y `uploads`, como hasta ahora.

## Antes de publicar

1. Migrar los archivos JSON a una base de datos administrada (por ejemplo, PostgreSQL) y probar la migración con una copia.
2. Mover fotografías a almacenamiento de objetos persistente (por ejemplo, S3 compatible) o a un volumen persistente del proveedor.
3. Sustituir el mapa de sesiones en memoria (`Map`) por un almacén de sesiones compartido y persistente. Las sesiones actuales se pierden al reiniciar el servidor y no sirven para múltiples instancias.
4. Configurar HTTPS para que la cookie `patitas_sid` use `Secure` en producción (`NODE_ENV=production`).
5. Configurar copias de seguridad y restauración de la base de datos y fotografías.
6. Definir límites de carga, monitoreo, registro de errores y política de privacidad.

## Importante

Esta entrega es una preparación de configuración, no un despliegue en la nube. El almacenamiento actual sigue siendo JSON y las sesiones siguen en memoria. No apuntes `PATITAS_DATA_DIR` ni `PATITAS_UPLOADS_DIR` a una carpeta efímera del proveedor, porque podrías perder datos.
