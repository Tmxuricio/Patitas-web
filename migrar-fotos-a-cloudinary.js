'use strict';

/**
 * Migra fotografías locales /uploads/... referenciadas por Neon a Cloudinary.
 * - No modifica los JSON locales ni borra archivos de uploads.
 * - Primero revisa que todos los archivos existan.
 * - Sube con public_id determinista para que se pueda volver a ejecutar.
 * - Actualiza datos JSONB en Neon solo después de terminar las subidas.
 *
 * Ejecutar desde la raíz del proyecto:
 *   node migrar-fotos-a-cloudinary.js
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cloudinary = require('cloudinary').v2;
const { pool, cerrarConexion } = require('./db');

const ROOT = __dirname;
const UPLOADS_DIR = process.env.PATITAS_UPLOADS_DIR
  ? path.resolve(process.env.PATITAS_UPLOADS_DIR)
  : path.join(ROOT, 'uploads');

function configurarCloudinary() {
  const faltantes = [
    'CLOUDINARY_CLOUD_NAME',
    'CLOUDINARY_API_KEY',
    'CLOUDINARY_API_SECRET'
  ].filter((nombre) => !process.env[nombre]);

  if (faltantes.length) {
    throw new Error(`Faltan variables en .env: ${faltantes.join(', ')}`);
  }

  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true
  });
}

function obtenerNombreLocal(valor) {
  if (typeof valor !== 'string') return null;
  const coincidencia = valor.match(/^\/?uploads\/([^?#]+)(?:[?#].*)?$/i);
  if (!coincidencia) return null;

  let nombre;
  try {
    nombre = decodeURIComponent(coincidencia[1]);
  } catch {
    nombre = coincidencia[1];
  }

  // Solo se permite un nombre de archivo, nunca rutas relativas o traversal.
  if (!nombre || nombre !== path.basename(nombre) || nombre.includes('..')) {
    throw new Error(`Ruta de fotografía no segura en Neon: ${valor}`);
  }
  return nombre;
}

function recorrerValores(valor, callback) {
  if (typeof valor === 'string') {
    callback(valor);
    return;
  }
  if (Array.isArray(valor)) {
    for (const elemento of valor) recorrerValores(elemento, callback);
    return;
  }
  if (valor && typeof valor === 'object') {
    for (const elemento of Object.values(valor)) recorrerValores(elemento, callback);
  }
}

function reemplazarRutas(valor, mapa) {
  if (typeof valor === 'string') {
    return mapa.get(valor)?.url || valor;
  }
  if (Array.isArray(valor)) {
    return valor.map((elemento) => reemplazarRutas(elemento, mapa));
  }
  if (valor && typeof valor === 'object') {
    const copia = {};
    for (const [clave, elemento] of Object.entries(valor)) {
      copia[clave] = reemplazarRutas(elemento, mapa);
    }
    return copia;
  }
  return valor;
}

function imagenesMascota(datos) {
  const principal = datos.fotografia || datos.imagen || datos.foto || '';
  const lista = Array.isArray(datos.fotografias) ? datos.fotografias : [];
  return [...new Set([principal, ...lista].filter((valor) => typeof valor === 'string' && valor.trim()))].slice(0, 6);
}

function publicIdDeUrl(url, mapa) {
  for (const resultado of mapa.values()) {
    if (resultado.url === url) return resultado.publicId;
  }
  return '';
}

async function main() {
  configurarCloudinary();

  if (!fs.existsSync(UPLOADS_DIR)) {
    throw new Error(`No existe la carpeta de fotografías: ${UPLOADS_DIR}`);
  }

  const colecciones = {};
  for (const tabla of ['mascotas', 'refugios']) {
    const resultado = await pool.query(`SELECT id, datos FROM ${tabla} ORDER BY id`);
    colecciones[tabla] = resultado.rows;
  }

  const rutasLocales = new Set();
  for (const filas of Object.values(colecciones)) {
    for (const fila of filas) {
      recorrerValores(fila.datos, (valor) => {
        const nombre = obtenerNombreLocal(valor);
        if (nombre) rutasLocales.add(valor);
      });
    }
  }

  if (rutasLocales.size === 0) {
    console.log('No hay fotografías locales /uploads pendientes de migrar.');
    return;
  }

  const archivosFaltantes = [];
  const archivosPorRuta = new Map();
  for (const ruta of rutasLocales) {
    const nombre = path.basename(ruta);
    const archivo = path.resolve(UPLOADS_DIR, nombre);
    if (!archivo.startsWith(path.resolve(UPLOADS_DIR) + path.sep) || !fs.existsSync(archivo)) {
      archivosFaltantes.push(ruta);
    } else {
      archivosPorRuta.set(ruta, archivo);
    }
  }

  if (archivosFaltantes.length) {
    console.error('No se modificó Neon. Faltan estos archivos locales:');
    for (const ruta of archivosFaltantes) console.error(` - ${ruta}`);
    throw new Error('Restaura los archivos desde tu respaldo o corrige las rutas antes de volver a ejecutar.');
  }

  console.log(`Se encontraron ${rutasLocales.size} fotografías locales para migrar.`);
  console.log('Subiendo fotografías a Cloudinary. Los archivos locales no se borrarán.');

  const mapaResultados = new Map();
  let numero = 0;
  for (const [ruta, archivo] of archivosPorRuta.entries()) {
    numero += 1;
    const hash = crypto.createHash('sha256').update(ruta).digest('hex').slice(0, 24);
    const resultado = await cloudinary.uploader.upload(archivo, {
      folder: 'patitas/migradas',
      public_id: `legacy_${hash}`,
      overwrite: true,
      resource_type: 'image'
    });
    mapaResultados.set(ruta, {
      url: resultado.secure_url,
      publicId: resultado.public_id
    });
    console.log(`[${numero}/${archivosPorRuta.size}] Subida: ${path.basename(archivo)}`);
  }

  const client = await pool.connect();
  let actualizados = { mascotas: 0, refugios: 0 };
  try {
    await client.query('BEGIN');

    for (const tabla of ['mascotas', 'refugios']) {
      for (const fila of colecciones[tabla]) {
        let datos = reemplazarRutas(fila.datos || {}, mapaResultados);

        if (tabla === 'mascotas') {
          const fotos = imagenesMascota(datos);
          if (fotos.length) {
            datos.fotografia = fotos[0];
            datos.fotografias = fotos;
            datos.fotografiaPublicId = publicIdDeUrl(fotos[0], mapaResultados) || datos.fotografiaPublicId || '';
            datos.fotografiasPublicIds = fotos.map((url) => publicIdDeUrl(url, mapaResultados) || '');
          }
          const fotografiaPrincipal = datos.fotografia || datos.imagen || datos.foto || null;
          await client.query(
            'UPDATE mascotas SET fotografia = $2, datos = $3::jsonb, actualizado_en = NOW() WHERE id = $1',
            [String(fila.id), fotografiaPrincipal, JSON.stringify(datos)]
          );
        } else {
          if (datos.fotografia) {
            datos.fotografiaPublicId = publicIdDeUrl(datos.fotografia, mapaResultados) || datos.fotografiaPublicId || '';
          }
          await client.query(
            'UPDATE refugios SET datos = $2::jsonb, actualizado_en = NOW() WHERE id = $1',
            [String(fila.id), JSON.stringify(datos)]
          );
        }
        actualizados[tabla] += 1;
      }
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  console.log('\nMIGRACIÓN DE FOTOGRAFÍAS COMPLETADA.');
  console.log(`Fotografías únicas subidas: ${mapaResultados.size}`);
  console.log(`Registros de mascotas revisados: ${actualizados.mascotas}`);
  console.log(`Registros de refugios revisados: ${actualizados.refugios}`);
  console.log('Las URL y public_id de Cloudinary quedaron guardados en datos JSONB de Neon.');
  console.log('La carpeta uploads y los JSON locales permanecen intactos como respaldo.');
}

main()
  .catch((error) => {
    console.error('\nNo se completó la migración de fotografías:');
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await cerrarConexion().catch(() => undefined);
  });
