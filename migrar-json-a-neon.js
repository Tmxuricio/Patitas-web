'use strict';

/**
 * Migración segura de los cuatro JSON locales de Patitas a Neon PostgreSQL.
 *
 * Uso:
 *   node migrar-json-a-neon.js          -> revisión en seco (NO escribe en Neon)
 *   node migrar-json-a-neon.js --apply  -> crea el esquema y copia/actualiza datos
 *
 * Los JSON originales NO se modifican ni se eliminan.
 * Se conserva cada objeto completo en la columna `datos` JSONB.
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const ROOT = __dirname;
const APLICAR = process.argv.includes('--apply');
const ARCHIVOS = {
  mascotas: path.join(ROOT, 'mascotas.json'),
  solicitudes: path.join(ROOT, 'solicitudes.json'),
  refugios: path.join(ROOT, 'refugios.json'),
  usuarios: path.join(ROOT, 'usuarios.json')
};

function leerArrayJson(nombre, archivo) {
  if (!fs.existsSync(archivo)) {
    throw new Error(`No se encontró ${nombre}: ${archivo}`);
  }

  let contenido;
  try {
    contenido = JSON.parse(fs.readFileSync(archivo, 'utf8'));
  } catch (error) {
    throw new Error(`${nombre}.json no contiene JSON válido: ${error.message}`);
  }

  if (!Array.isArray(contenido)) {
    throw new Error(`${nombre}.json debe contener un arreglo JSON.`);
  }

  const ids = new Set();
  for (const [indice, registro] of contenido.entries()) {
    if (!registro || typeof registro !== 'object' || Array.isArray(registro)) {
      throw new Error(`${nombre}.json: el registro ${indice + 1} no es un objeto válido.`);
    }
    if (registro.id === undefined || registro.id === null || String(registro.id).trim() === '') {
      throw new Error(`${nombre}.json: el registro ${indice + 1} no tiene id.`);
    }
    const id = String(registro.id);
    if (ids.has(id)) throw new Error(`${nombre}.json contiene un id duplicado: ${id}`);
    ids.add(id);
  }
  return contenido;
}

function texto(valor) {
  if (valor === undefined || valor === null || String(valor).trim() === '') return null;
  return String(valor);
}

function numero(valor) {
  if (valor === undefined || valor === null || String(valor).trim() === '') return null;
  const n = Number(valor);
  return Number.isFinite(n) ? n : null;
}

function json(valor) {
  return JSON.stringify(valor ?? null);
}

function obtenerResumenRelaciones(datos) {
  const idsMascotas = new Set(datos.mascotas.map((x) => String(x.id)));
  const idsRefugios = new Set(datos.refugios.map((x) => String(x.id)));
  const idsUsuarios = new Set(datos.usuarios.map((x) => String(x.id)));

  const solicitudesSinMascota = datos.solicitudes.filter(
    (s) => s.mascotaId && !idsMascotas.has(String(s.mascotaId))
  );
  const mascotasSinRefugio = datos.mascotas.filter(
    (m) => m.refugioId && !idsRefugios.has(String(m.refugioId))
  );
  const solicitudesSinRefugio = datos.solicitudes.filter(
    (s) => s.refugioId && !idsRefugios.has(String(s.refugioId))
  );
  const solicitudesSinCuenta = datos.solicitudes.filter(
    (s) => s.adoptanteId && !idsUsuarios.has(String(s.adoptanteId))
  );
  const usuariosSinRefugio = datos.usuarios.filter(
    (u) => u.refugioId && !idsRefugios.has(String(u.refugioId))
  );

  return {
    solicitudesSinMascota,
    mascotasSinRefugio,
    solicitudesSinRefugio,
    solicitudesSinCuenta,
    usuariosSinRefugio
  };
}

function imprimirResumen(datos, relaciones) {
  console.log('\nPATITAS — REVISIÓN DE MIGRACIÓN A NEON');
  console.log('--------------------------------------');
  console.log(`Mascotas:    ${datos.mascotas.length}`);
  console.log(`Solicitudes: ${datos.solicitudes.length}`);
  console.log(`Refugios:    ${datos.refugios.length}`);
  console.log(`Usuarios:    ${datos.usuarios.length}`);
  console.log('\nRelaciones históricas que se conservarán:');
  console.log(`Solicitudes cuyo mascotaId no aparece en mascotas.json: ${relaciones.solicitudesSinMascota.length}`);
  console.log(`Mascotas cuyo refugioId no aparece en refugios.json: ${relaciones.mascotasSinRefugio.length}`);
  console.log(`Solicitudes cuyo refugioId no aparece en refugios.json: ${relaciones.solicitudesSinRefugio.length}`);
  console.log(`Solicitudes cuyo adoptanteId no aparece en usuarios.json: ${relaciones.solicitudesSinCuenta.length}`);
  console.log(`Usuarios cuyo refugioId no aparece en refugios.json: ${relaciones.usuariosSinRefugio.length}`);
  console.log('\nCada registro completo se guardará en la columna JSONB `datos`.');
}

async function insertarRefugios(client, registros) {
  const sql = `
    INSERT INTO refugios (id, nombre, ubicacion, telefono, correo, latitud, longitud, datos, actualizado_en)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,NOW())
    ON CONFLICT (id) DO UPDATE SET
      nombre=EXCLUDED.nombre, ubicacion=EXCLUDED.ubicacion, telefono=EXCLUDED.telefono,
      correo=EXCLUDED.correo, latitud=EXCLUDED.latitud, longitud=EXCLUDED.longitud,
      datos=EXCLUDED.datos, actualizado_en=NOW()`;
  for (const r of registros) {
    await client.query(sql, [String(r.id), texto(r.nombre), texto(r.ubicacion), texto(r.telefono), texto(r.correo), numero(r.latitud), numero(r.longitud), json(r)]);
  }
}

async function insertarMascotas(client, registros) {
  const sql = `
    INSERT INTO mascotas (id, refugio_id, nombre, especie, estado, fotografia, datos, actualizado_en)
    VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,NOW())
    ON CONFLICT (id) DO UPDATE SET
      refugio_id=EXCLUDED.refugio_id, nombre=EXCLUDED.nombre, especie=EXCLUDED.especie,
      estado=EXCLUDED.estado, fotografia=EXCLUDED.fotografia, datos=EXCLUDED.datos, actualizado_en=NOW()`;
  for (const r of registros) {
    await client.query(sql, [String(r.id), texto(r.refugioId), texto(r.nombre), texto(r.especie), texto(r.estado), texto(r.fotografia || r.imagen || r.foto), json(r)]);
  }
}

async function insertarUsuarios(client, registros) {
  const sql = `
    INSERT INTO usuarios (id, rol, nombre, email, refugio_id, sal, password_hash, favoritos, datos, actualizado_en)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,NOW())
    ON CONFLICT (id) DO UPDATE SET
      rol=EXCLUDED.rol, nombre=EXCLUDED.nombre, email=EXCLUDED.email,
      refugio_id=EXCLUDED.refugio_id, sal=EXCLUDED.sal, password_hash=EXCLUDED.password_hash,
      favoritos=EXCLUDED.favoritos, datos=EXCLUDED.datos, actualizado_en=NOW()`;
  for (const r of registros) {
    const favoritos = Array.isArray(r.favoritos) ? r.favoritos : [];
    await client.query(sql, [String(r.id), texto(r.rol), texto(r.nombre), texto(r.email), texto(r.refugioId), texto(r.sal), texto(r.passwordHash), json(favoritos), json(r)]);
  }
}

async function insertarSolicitudes(client, registros) {
  const sql = `
    INSERT INTO solicitudes (id, mascota_id, refugio_id, adoptante_id, estado, fecha, datos, actualizado_en)
    VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,NOW())
    ON CONFLICT (id) DO UPDATE SET
      mascota_id=EXCLUDED.mascota_id, refugio_id=EXCLUDED.refugio_id,
      adoptante_id=EXCLUDED.adoptante_id, estado=EXCLUDED.estado, fecha=EXCLUDED.fecha,
      datos=EXCLUDED.datos, actualizado_en=NOW()`;
  for (const r of registros) {
    await client.query(sql, [String(r.id), texto(r.mascotaId), texto(r.refugioId), texto(r.adoptanteId), texto(r.estado), texto(r.fecha || r.fechaEnvio), json(r)]);
  }
}

async function main() {
  const datos = {
    mascotas: leerArrayJson('mascotas', ARCHIVOS.mascotas),
    solicitudes: leerArrayJson('solicitudes', ARCHIVOS.solicitudes),
    refugios: leerArrayJson('refugios', ARCHIVOS.refugios),
    usuarios: leerArrayJson('usuarios', ARCHIVOS.usuarios)
  };
  const relaciones = obtenerResumenRelaciones(datos);
  imprimirResumen(datos, relaciones);

  if (!APLICAR) {
    console.log('\nMODO DE REVISIÓN: no se conectó a Neon ni se modificó ningún dato.');
    console.log('Si el resumen es correcto, ejecuta: node migrar-json-a-neon.js --apply');
    return;
  }

  const connectionString = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('Falta DATABASE_URL_UNPOOLED o DATABASE_URL en .env.');
  }
  if (!process.env.DATABASE_URL_UNPOOLED) {
    console.warn('Aviso: DATABASE_URL_UNPOOLED no está configurada; se usará DATABASE_URL para la migración.');
  }

  const client = new Client({ connectionString });
  await client.connect();
  try {
    const schema = fs.readFileSync(path.join(ROOT, 'schema.sql'), 'utf8');
    await client.query('BEGIN');
    await client.query(schema);
    await insertarRefugios(client, datos.refugios);
    await insertarMascotas(client, datos.mascotas);
    await insertarUsuarios(client, datos.usuarios);
    await insertarSolicitudes(client, datos.solicitudes);

    const conteos = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM mascotas) AS mascotas,
        (SELECT COUNT(*)::int FROM solicitudes) AS solicitudes,
        (SELECT COUNT(*)::int FROM refugios) AS refugios,
        (SELECT COUNT(*)::int FROM usuarios) AS usuarios
    `);
    await client.query('COMMIT');

    console.log('\nMIGRACIÓN COMPLETADA. Conteos actuales en Neon:');
    console.table(conteos.rows[0]);
    console.log('Los JSON locales permanecen intactos como respaldo.');
    console.log('Las fotografías siguen en uploads; su traslado a almacenamiento de objetos será una fase posterior.');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error('\nNo se completó la migración:', error.message);
  process.exitCode = 1;
});
