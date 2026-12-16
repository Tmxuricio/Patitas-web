'use strict';

// Acceso de Patitas a Neon PostgreSQL.
// DATABASE_URL se obtiene de .env y nunca debe escribirse aquí.
require('dotenv').config();
const { Pool } = require('pg');

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('Falta DATABASE_URL en .env. Configura la conexión agrupada de Neon.');
}

const pool = new Pool({
  connectionString,
  max: Number(process.env.PG_POOL_MAX || 5),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 15000,
  keepAlive: true
});

pool.on('error', (error) => {
  console.error('Error inesperado en el pool de PostgreSQL:', error.message);
});

const TABLAS = {
  mascotas: {
    nombre: 'mascotas',
    columnas: ['id', 'refugio_id', 'nombre', 'especie', 'estado', 'fotografia', 'datos'],
    valores: (r) => [
      String(r.id), texto(r.refugioId), texto(r.nombre), texto(r.especie),
      texto(r.estado), texto(r.fotografia || r.imagen || r.foto), JSON.stringify(r)
    ],
    actualizar: 'refugio_id=EXCLUDED.refugio_id, nombre=EXCLUDED.nombre, especie=EXCLUDED.especie, estado=EXCLUDED.estado, fotografia=EXCLUDED.fotografia, datos=EXCLUDED.datos, actualizado_en=NOW()'
  },
  solicitudes: {
    nombre: 'solicitudes',
    columnas: ['id', 'mascota_id', 'refugio_id', 'adoptante_id', 'estado', 'fecha', 'datos'],
    valores: (r) => [
      String(r.id), texto(r.mascotaId), texto(r.refugioId), texto(r.adoptanteId),
      texto(r.estado), texto(r.fecha || r.fechaEnvio), JSON.stringify(r)
    ],
    actualizar: 'mascota_id=EXCLUDED.mascota_id, refugio_id=EXCLUDED.refugio_id, adoptante_id=EXCLUDED.adoptante_id, estado=EXCLUDED.estado, fecha=EXCLUDED.fecha, datos=EXCLUDED.datos, actualizado_en=NOW()'
  },
  refugios: {
    nombre: 'refugios',
    columnas: ['id', 'nombre', 'ubicacion', 'telefono', 'correo', 'latitud', 'longitud', 'datos'],
    valores: (r) => [
      String(r.id), texto(r.nombre), texto(r.ubicacion), texto(r.telefono), texto(r.correo),
      numero(r.latitud), numero(r.longitud), JSON.stringify(r)
    ],
    actualizar: 'nombre=EXCLUDED.nombre, ubicacion=EXCLUDED.ubicacion, telefono=EXCLUDED.telefono, correo=EXCLUDED.correo, latitud=EXCLUDED.latitud, longitud=EXCLUDED.longitud, datos=EXCLUDED.datos, actualizado_en=NOW()'
  },
  usuarios: {
    nombre: 'usuarios',
    columnas: ['id', 'rol', 'nombre', 'email', 'refugio_id', 'sal', 'password_hash', 'favoritos', 'datos'],
    valores: (r) => [
      String(r.id), texto(r.rol), texto(r.nombre), texto(r.email), texto(r.refugioId),
      texto(r.sal), texto(r.passwordHash), JSON.stringify(Array.isArray(r.favoritos) ? r.favoritos : []), JSON.stringify(r)
    ],
    actualizar: 'rol=EXCLUDED.rol, nombre=EXCLUDED.nombre, email=EXCLUDED.email, refugio_id=EXCLUDED.refugio_id, sal=EXCLUDED.sal, password_hash=EXCLUDED.password_hash, favoritos=EXCLUDED.favoritos, datos=EXCLUDED.datos, actualizado_en=NOW()'
  }
};

function texto(valor) {
  if (valor === undefined || valor === null || String(valor).trim() === '') return null;
  return String(valor);
}

function numero(valor) {
  if (valor === undefined || valor === null || String(valor).trim() === '') return null;
  const n = Number(valor);
  return Number.isFinite(n) ? n : null;
}

function validarTipo(tipo) {
  const config = TABLAS[tipo];
  if (!config) throw new Error(`Colección de datos no reconocida: ${tipo}`);
  return config;
}

async function leerColeccion(tipo, executor = pool) {
  const config = validarTipo(tipo);
  const resultado = await executor.query(
    `SELECT datos FROM ${config.nombre} ORDER BY creado_en ASC, id ASC`
  );
  return resultado.rows.map((fila) => fila.datos);
}

async function guardarColecciones(colecciones) {
  const entradas = Object.entries(colecciones || {});
  if (!entradas.length) return;

  for (const [tipo, registros] of entradas) {
    validarTipo(tipo);
    if (!Array.isArray(registros)) throw new Error(`La colección ${tipo} debe ser un arreglo.`);
    const ids = new Set();
    for (const registro of registros) {
      if (!registro || typeof registro !== 'object' || registro.id === undefined || registro.id === null) {
        throw new Error(`Hay un registro sin identificador en ${tipo}.`);
      }
      const id = String(registro.id);
      if (!id.trim() || ids.has(id)) throw new Error(`Hay un identificador vacío o duplicado en ${tipo}: ${id}`);
      ids.add(id);
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Un candado común evita que dos escrituras de reemplazo de colecciones se crucen.
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [41827, 1]);

    for (const [tipo, registros] of entradas) {
      const config = validarTipo(tipo);
      const placeholders = config.columnas.map((_, i) => `$${i + 1}`).join(', ');
      const columnasSql = config.columnas.join(', ');
      const sql = `INSERT INTO ${config.nombre} (${columnasSql}, actualizado_en) VALUES (${placeholders}, NOW()) ON CONFLICT (id) DO UPDATE SET ${config.actualizar}`;

      for (const registro of registros) {
        await client.query(sql, config.valores(registro));
      }

      const ids = registros.map((r) => String(r.id));
      if (ids.length) {
        await client.query(`DELETE FROM ${config.nombre} WHERE NOT (id = ANY($1::text[]))`, [ids]);
      } else {
        await client.query(`DELETE FROM ${config.nombre}`);
      }
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function probarConexion() {
  const resultado = await pool.query('SELECT NOW() AS fecha_servidor, current_database() AS base_datos');
  return resultado.rows[0];
}

async function cerrarConexion() {
  await pool.end();
}

module.exports = {
  pool,
  leerColeccion,
  guardarColecciones,
  probarConexion,
  cerrarConexion
};
