

const express = require('express');

const fs = require('fs');

const path = require('path');

const crypto = require('crypto');
const https = require('https');
require('dotenv').config();
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const { pool, leerColeccion: leerColeccionDB, guardarColecciones, probarConexion, cerrarConexion } = require('./db');



const app = express();

const PORT = Number(process.env.PORT || 3000);


// Geocodificación inversa: la dirección siempre se obtiene del punto elegido en el mapa.
// Se usa Nominatim de OpenStreetMap con caché y una pausa mínima de 1.1 s entre consultas.
const cacheDireccionesMapa = new Map();
let colaGeocodificacion = Promise.resolve();
let ultimaConsultaNominatim = 0;

async function geocodificarCoordenadas(latitud, longitud) {
  const clave = `${Number(latitud).toFixed(6)},${Number(longitud).toFixed(6)}`;
  if (cacheDireccionesMapa.has(clave)) return Promise.resolve(cacheDireccionesMapa.get(clave));
  try {
    const guardado = (await leerJSON('refugios')).find(r => r.direccionFuente === 'mapa' &&
      coordenadasRefugioValidas(r) &&
      `${Number(r.latitud).toFixed(6)},${Number(r.longitud).toFixed(6)}` === clave &&
      String(r.direccionMapa || '').trim());
    if (guardado) {
      cacheDireccionesMapa.set(clave, guardado.direccionMapa);
      return Promise.resolve(guardado.direccionMapa);
    }
  } catch (error) {
    console.warn('No se pudo consultar la caché local de direcciones:', error.message);
  }

  const tarea = colaGeocodificacion.then(async () => {
    if (cacheDireccionesMapa.has(clave)) return cacheDireccionesMapa.get(clave);

    const espera = Math.max(0, 1100 - (Date.now() - ultimaConsultaNominatim));
    if (espera) await new Promise(resolve => setTimeout(resolve, espera));
    ultimaConsultaNominatim = Date.now();

    const url = new URL('https://nominatim.openstreetmap.org/reverse');
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('lat', String(latitud));
    url.searchParams.set('lon', String(longitud));
    url.searchParams.set('zoom', '18');
    url.searchParams.set('addressdetails', '1');
    url.searchParams.set('accept-language', 'es');

    const datos = await new Promise((resolve, reject) => {
      const solicitud = https.get(url, {
        headers: {
          'User-Agent': 'Patitas/1.0 (proyecto académico de adopción animal)',
          'Accept': 'application/json'
        }
      }, respuesta => {
        let cuerpo = '';
        respuesta.setEncoding('utf8');
        respuesta.on('data', fragmento => { cuerpo += fragmento; });
        respuesta.on('end', () => {
          if (respuesta.statusCode !== 200) {
            return reject(new Error(`El servicio de direcciones respondió con código ${respuesta.statusCode}. Intenta de nuevo más tarde.`));
          }
          try {
            const resultado = JSON.parse(cuerpo);
            if (!resultado || !resultado.display_name) {
              return reject(new Error('OpenStreetMap no encontró una dirección para ese punto. Mueve un poco el marcador e inténtalo otra vez.'));
            }
            resolve(resultado);
          } catch (error) {
            reject(new Error('No se pudo interpretar la dirección recibida del mapa.'));
          }
        });
      });
      solicitud.setTimeout(12000, () => solicitud.destroy(new Error('La consulta de dirección tardó demasiado. Revisa tu conexión e inténtalo nuevamente.')));
      solicitud.on('error', reject);
    });

    const direccion = String(datos.display_name).trim();
    cacheDireccionesMapa.set(clave, direccion);
    return direccion;
  });

  // Mantiene viva la cola aunque una consulta falle.
  colaGeocodificacion = tarea.catch(() => undefined);
  return tarea;
}

function coordenadasRefugioValidas(refugio) {
  const latTexto = String(refugio?.latitud ?? '').trim();
  const lngTexto = String(refugio?.longitud ?? '').trim();
  const lat = Number(latTexto);
  const lng = Number(lngTexto);
  return latTexto !== '' && lngTexto !== '' && Number.isFinite(lat) && Number.isFinite(lng) &&
    lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

// No expone las direcciones antiguas escritas manualmente: solo publica las obtenidas del mapa.
function refugioParaCliente(refugio) {
  const direccion = coordenadasRefugioValidas(refugio) && refugio.direccionFuente === 'mapa'
    ? String(refugio.direccionMapa || '')
    : '';
  return { ...refugio, ubicacion: direccion, direccionMapa: direccion };
}

function fotografiasDeMascota(mascota) {
  const lista = Array.isArray(mascota?.fotografias) ? mascota.fotografias : [];
  const principal = mascota?.fotografia || mascota?.imagen || mascota?.foto || '';
  return [...new Set([principal, ...lista].filter(Boolean))].slice(0, 6);
}

// ==========================================

// CONFIGURACIÓN

// ==========================================



app.use(express.json());


// Carpeta para fotografías subidas.
const DATA_DIR = process.env.PATITAS_DATA_DIR ? path.resolve(process.env.PATITAS_DATA_DIR) : __dirname;
const UPLOADS_DIR = process.env.PATITAS_UPLOADS_DIR ? path.resolve(process.env.PATITAS_UPLOADS_DIR) : path.join(DATA_DIR, 'uploads');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// Las nuevas fotografías se reciben en memoria y se envían directamente a Cloudinary.
// La carpeta local uploads se conserva para servir imágenes antiguas durante la transición.
const subirFoto = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const permitidos = ['image/jpeg', 'image/png', 'image/webp'];
    if (!permitidos.includes(file.mimetype)) {
      return cb(new Error('La fotografía debe ser JPG, PNG o WEBP.'));
    }
    cb(null, true);
  }
});

function cloudinaryConfigurado() {
  return Boolean(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET);
}

function exigirCloudinary() {
  if (!cloudinaryConfigurado()) {
    throw new Error('Faltan CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY o CLOUDINARY_API_SECRET en .env.');
  }
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true
  });
}

function subirBufferCloudinary(archivo, carpeta) {
  exigirCloudinary();
  if (!archivo || !Buffer.isBuffer(archivo.buffer)) {
    return Promise.reject(new Error('No se recibió el contenido de la fotografía.'));
  }
  return new Promise((resolve, reject) => {
    const flujo = cloudinary.uploader.upload_stream({
      folder: carpeta,
      resource_type: 'image',
      use_filename: false,
      unique_filename: true,
      overwrite: false
    }, (error, resultado) => {
      if (error) return reject(error);
      if (!resultado?.secure_url || !resultado?.public_id) {
        return reject(new Error('Cloudinary no devolvió la URL y el identificador de la fotografía.'));
      }
      resolve({ url: resultado.secure_url, publicId: resultado.public_id });
    });
    flujo.end(archivo.buffer);
  });
}

async function eliminarRecursosCloudinary(publicIds = []) {
  const unicos = [...new Set(publicIds.filter(Boolean))];
  if (!unicos.length || !cloudinaryConfigurado()) return;
  exigirCloudinary();
  for (const publicId of unicos) {
    try {
      await cloudinary.uploader.destroy(publicId, { resource_type: 'image', invalidate: true });
    } catch (error) {
      console.warn(`No se pudo eliminar la imagen ${publicId} de Cloudinary:`, error.message);
    }
  }
}

// Con memoryStorage no hay archivos temporales en disco que borrar.
function borrarArchivosSubidos() { /* La memoria se libera al terminar la solicitud. */ }



// Los datos transaccionales se leen y guardan en Neon PostgreSQL.
// Los JSON locales se conservan como respaldo y ya no son fuente activa.


// ==========================================
// SESIONES Y AUTENTICACIÓN (prototipo local)
// ==========================================

// Las sesiones se almacenan en PostgreSQL para sobrevivir a reinicios y despliegues.
// En la tabla solo se guarda el hash SHA-256 del token; el token original vive
// únicamente en la cookie HttpOnly del navegador.
const DURACION_SESION_MS = 8 * 60 * 60 * 1000;
const NOMBRE_COOKIE = 'patitas_sid';
const TABLA_SESIONES = 'patitas_sesiones';

function obtenerCookie(req, nombre) {
  const cookies = String(req.headers.cookie || '').split(';');
  const encontrada = cookies.map(c => c.trim()).find(c => c.startsWith(nombre + '='));
  if (!encontrada) return null;
  try {
    return decodeURIComponent(encontrada.substring(nombre.length + 1));
  } catch {
    return null;
  }
}

function hashTokenSesion(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function cookieSegura() {
  return process.env.NODE_ENV === 'production' ? '; Secure' : '';
}

function limpiarCookieSesion(res) {
  res.setHeader('Set-Cookie', `${NOMBRE_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${cookieSegura()}`);
}

async function prepararTablaSesiones() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${TABLA_SESIONES} (
      token_hash CHAR(64) PRIMARY KEY,
      usuario_id TEXT NOT NULL,
      expira TIMESTAMPTZ NOT NULL,
      creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_patitas_sesiones_usuario ON ${TABLA_SESIONES} (usuario_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_patitas_sesiones_expira ON ${TABLA_SESIONES} (expira)`);
  await pool.query(`DELETE FROM ${TABLA_SESIONES} WHERE expira <= NOW()`);
}

function usuarioPublico(usuario) {
  if (!usuario) return null;
  return {
    id: usuario.id,
    rol: usuario.rol,
    nombre: usuario.nombre,
    email: usuario.email,
    refugioId: usuario.refugioId || null
  };
}

async function crearSesion(res, usuario) {
  const token = crypto.randomBytes(32).toString('hex');
  const expira = new Date(Date.now() + DURACION_SESION_MS);
  // Limpia registros vencidos durante el inicio de una nueva sesión.
  await pool.query(`DELETE FROM ${TABLA_SESIONES} WHERE expira <= NOW()`);
  await pool.query(
    `INSERT INTO ${TABLA_SESIONES} (token_hash, usuario_id, expira) VALUES ($1, $2, $3)`,
    [hashTokenSesion(token), String(usuario.id), expira]
  );
  const maxAge = Math.floor(DURACION_SESION_MS / 1000);
  res.setHeader('Set-Cookie', `${NOMBRE_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}; Expires=${expira.toUTCString()}${cookieSegura()}`);
}

app.use(async (req, res, next) => {
  const token = obtenerCookie(req, NOMBRE_COOKIE);
  req.usuario = null;
  if (!token) return next();

  try {
    const tokenHash = hashTokenSesion(token);
    const sesion = await pool.query(
      `SELECT usuario_id FROM ${TABLA_SESIONES} WHERE token_hash = $1 AND expira > NOW() LIMIT 1`,
      [tokenHash]
    );
    if (!sesion.rowCount) {
      limpiarCookieSesion(res);
      return next();
    }

    const resultadoUsuario = await pool.query(
      'SELECT datos FROM usuarios WHERE id = $1 LIMIT 1',
      [String(sesion.rows[0].usuario_id)]
    );
    const usuario = resultadoUsuario.rows[0]?.datos || null;
    if (!usuario) {
      await pool.query(`DELETE FROM ${TABLA_SESIONES} WHERE token_hash = $1`, [tokenHash]);
      limpiarCookieSesion(res);
      return next();
    }

    req.usuario = usuario;
    return next();
  } catch (error) {
    return next(error);
  }
});

// Serializa las mutaciones en una instancia para evitar que dos formularios
// sobrescriban simultáneamente una colección completa con una versión antigua.
let colaEscrituras = Promise.resolve();
function serializarEscrituras(req, res, next) {
  const turnoAnterior = colaEscrituras;
  let liberarTurno;
  colaEscrituras = new Promise((resolve) => { liberarTurno = resolve; });
  turnoAnterior.then(() => {
    let liberado = false;
    const liberar = () => {
      if (liberado) return;
      liberado = true;
      liberarTurno();
    };
    res.once('finish', liberar);
    res.once('close', liberar);
    try { next(); } catch (error) { liberar(); next(error); }
  }).catch((error) => {
    liberarTurno();
    next(error);
  });
}

function exigirSesion(req, res, next) {
  if (!req.usuario) return res.status(401).json({ error: 'Inicia sesión para continuar.' });
  next();
}

function exigirRol(rol) {
  return (req, res, next) => {
    if (!req.usuario) return res.status(401).json({ error: 'Inicia sesión para continuar.' });
    if (req.usuario.rol !== rol) return res.status(403).json({ error: 'No tienes permiso para acceder a esta sección.' });
    next();
  };
}

function verificarContrasena(contrasena, sal, hashGuardado) {
  const hash = crypto.scryptSync(contrasena, sal, 64);
  const esperado = Buffer.from(hashGuardado, 'hex');
  return esperado.length === hash.length && crypto.timingSafeEqual(hash, esperado);
}

// Crear cuenta para adoptante o vincular una cuenta a un refugio existente.
app.post('/api/auth/registro', serializarEscrituras, async (req, res) => {
  try {
    const { rol, nombre, email, password, refugioId } = req.body || {};
    const correo = String(email || '').trim().toLowerCase();
    const clave = String(password || '');
    if (!['adoptante', 'refugio'].includes(rol)) return res.status(400).json({ error: 'Selecciona Adoptante o Refugio.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo)) return res.status(400).json({ error: 'Escribe un correo electrónico válido.' });
    if (clave.length < 8) return res.status(400).json({ error: 'La contraseña debe tener al menos 8 caracteres.' });
    if ((await leerJSON('usuarios')).some(u => u.email === correo)) return res.status(409).json({ error: 'Ese correo ya tiene una cuenta.' });

    let nombreCuenta = String(nombre || '').trim();
    let idRefugio = null;
    if (rol === 'adoptante' && nombreCuenta.length < 2) return res.status(400).json({ error: 'El nombre debe tener al menos 2 caracteres.' });
    if (rol === 'refugio') {
      if (!refugioId) return res.status(400).json({ error: 'Selecciona el refugio que administrará esta cuenta.' });
      const refugio = buscarPorId(await leerJSON('refugios'), refugioId);
      if (!refugio) return res.status(404).json({ error: 'El refugio seleccionado no existe.' });
      if ((await leerJSON('usuarios')).some(u => u.rol === 'refugio' && String(u.refugioId) === String(refugio.id))) {
        return res.status(409).json({ error: 'Ese refugio ya tiene una cuenta vinculada. Inicia sesión con ella.' });
      }
      idRefugio = refugio.id;
      nombreCuenta = refugio.nombre;
    }

    const sal = crypto.randomBytes(16).toString('hex');
    const nuevoUsuario = {
      id: generarId(), rol, nombre: nombreCuenta, email: correo,
      sal, passwordHash: crypto.scryptSync(clave, sal, 64).toString('hex'),
      refugioId: idRefugio, fechaRegistro: new Date().toISOString()
    };
    const usuarios = await leerJSON('usuarios');
    usuarios.push(nuevoUsuario);
    await guardarJSON('usuarios', usuarios);
    await crearSesion(res, nuevoUsuario);
    res.status(201).json({ mensaje: 'Cuenta creada correctamente.', usuario: usuarioPublico(nuevoUsuario) });
  } catch (error) { enviarError(res, error); }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const usuario = (await leerJSON('usuarios')).find(u => u.email === email);
    if (!usuario || !verificarContrasena(password, usuario.sal, usuario.passwordHash)) {
      return res.status(401).json({ error: 'Correo o contraseña incorrectos.' });
    }
    await crearSesion(res, usuario);
    res.json({ mensaje: 'Sesión iniciada.', usuario: usuarioPublico(usuario) });
  } catch (error) { enviarError(res, error); }
});

app.get('/api/auth/me', (req, res) => {
  res.json({ usuario: usuarioPublico(req.usuario) });
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    const token = obtenerCookie(req, NOMBRE_COOKIE);
    if (token) {
      await pool.query(
        `DELETE FROM ${TABLA_SESIONES} WHERE token_hash = $1`,
        [hashTokenSesion(token)]
      );
    }
    limpiarCookieSesion(res);
    res.json({ mensaje: 'Sesión cerrada.' });
  } catch (error) {
    enviarError(res, error);
  }
});

app.get('/api/auth/mis-solicitudes', exigirRol('adoptante'), async (req, res) => {
  try {
    const solicitudes = (await leerJSON('solicitudes')).filter(s => String(s.adoptanteId || '') === String(req.usuario.id));
    res.json(solicitudes);
  } catch (error) { enviarError(res, error); }
});

// Favoritos privados de cada cuenta de adoptante.
app.get('/api/auth/favoritos', exigirRol('adoptante'), async (req, res) => {
  try {
    const usuario = (await leerJSON('usuarios')).find(u => String(u.id) === String(req.usuario.id));
    const ids = Array.isArray(usuario?.favoritos) ? usuario.favoritos.map(String) : [];
    const mascotas = (await leerJSON('mascotas')).filter(m => ids.includes(String(m.id)));
    res.json({ ids, mascotas });
  } catch (error) { enviarError(res, error); }
});

app.post('/api/auth/favoritos/:mascotaId', exigirRol('adoptante'), serializarEscrituras, async (req, res) => {
  try {
    const mascota = buscarPorId(await leerJSON('mascotas'), req.params.mascotaId);
    if (!mascota) return res.status(404).json({ error: 'No se encontró la mascota.' });
    const usuarios = await leerJSON('usuarios');
    const usuario = usuarios.find(u => String(u.id) === String(req.usuario.id));
    if (!usuario) return res.status(404).json({ error: 'No se encontró la cuenta.' });
    usuario.favoritos = Array.isArray(usuario.favoritos) ? usuario.favoritos.map(String) : [];
    if (!usuario.favoritos.includes(String(mascota.id))) usuario.favoritos.push(String(mascota.id));
    await guardarJSON('usuarios', usuarios);
    res.json({ mensaje: 'Mascota agregada a favoritos.', ids: usuario.favoritos });
  } catch (error) { enviarError(res, error); }
});

app.delete('/api/auth/favoritos/:mascotaId', exigirRol('adoptante'), serializarEscrituras, async (req, res) => {
  try {
    const usuarios = await leerJSON('usuarios');
    const usuario = usuarios.find(u => String(u.id) === String(req.usuario.id));
    if (!usuario) return res.status(404).json({ error: 'No se encontró la cuenta.' });
    usuario.favoritos = (Array.isArray(usuario.favoritos) ? usuario.favoritos : []).map(String).filter(id => id !== String(req.params.mascotaId));
    await guardarJSON('usuarios', usuarios);
    res.json({ mensaje: 'Mascota retirada de favoritos.', ids: usuario.favoritos });
  } catch (error) { enviarError(res, error); }
});

app.get('/api/auth/panel-refugio', exigirRol('refugio'), async (req, res) => {
  try {
    const refugio = buscarPorId(await leerJSON('refugios'), req.usuario.refugioId);
    if (!refugio) return res.status(404).json({ error: 'El refugio vinculado a esta cuenta ya no existe.' });
    const mascotas = (await leerJSON('mascotas')).filter(m => String(m.refugioId) === String(refugio.id));
    const ids = new Set(mascotas.map(m => String(m.id)));
    const solicitudes = (await leerJSON('solicitudes')).filter(s => ids.has(String(s.mascotaId)));
    res.json({ refugio: refugioParaCliente(refugio), mascotas, solicitudes });
  } catch (error) { enviarError(res, error); }
});

// Acción protegida: el refugio solo puede resolver solicitudes de sus propias mascotas.
app.patch('/api/auth/refugio/solicitudes/:id', exigirRol('refugio'), serializarEscrituras, async (req, res) => {
  try {
    const estado = req.body?.estado;
    if (!['Aprobada', 'Rechazada'].includes(estado)) return res.status(400).json({ error: 'El estado debe ser Aprobada o Rechazada.' });
    const solicitudes = await leerJSON('solicitudes');
    const mascotas = await leerJSON('mascotas');
    const solicitud = buscarPorId(solicitudes, req.params.id);
    if (!solicitud) return res.status(404).json({ error: 'Solicitud no encontrada.' });
    const mascota = buscarPorId(mascotas, solicitud.mascotaId);
    if (!mascota || String(mascota.refugioId) !== String(req.usuario.refugioId)) {
      return res.status(403).json({ error: 'Esta solicitud no pertenece a tu refugio.' });
    }
    if (solicitud.estado !== 'Pendiente') return res.status(409).json({ error: 'Esta solicitud ya fue atendida.' });
    const otraAprobada = solicitudes.some(s => String(s.mascotaId) === String(mascota.id) && s.estado === 'Aprobada' && String(s.id) !== String(solicitud.id));
    if (otraAprobada && estado === 'Aprobada') return res.status(409).json({ error: 'Esta mascota ya tiene otra solicitud aprobada.' });
    solicitud.estado = estado;
    solicitud.fechaRespuesta = new Date().toISOString();
    if (estado === 'Aprobada') mascota.estado = 'Adoptado';
    else {
      const pendientes = solicitudes.some(s => String(s.mascotaId) === String(mascota.id) && s.estado === 'Pendiente' && String(s.id) !== String(solicitud.id));
      mascota.estado = pendientes ? 'Pendiente' : 'Activo';
    }
    await guardarMultiples({ mascotas, solicitudes });
    res.json({ mensaje: 'Solicitud actualizada.', solicitud, mascota });
  } catch (error) { enviarError(res, error); }
});

// ==========================================
// FUNCIONES AUXILIARES

// ==========================================



async function leerJSON(tipo) {
  return leerColeccionDB(tipo);
}

async function guardarJSON(tipo, datos) {
  return guardarColecciones({ [tipo]: datos });
}

async function guardarMultiples(colecciones) {
  return guardarColecciones(colecciones);
}

function generarId() {

return crypto.randomUUID();

}



function buscarPorId(lista, id) {

return lista.find(

    elemento => String(elemento.id) === String(id)

  );

}



function enviarError(res, error, codigo = 500) {

  console.error(error);



return res.status(codigo).json({

    error: error.message || 'Ocurrió un error en el servidor.'

  });

}



// ==========================================

// SINCRONIZAR ESTADOS DE MASCOTAS

// ==========================================



async function sincronizarEstadosMascotas() {

const mascotas = await leerJSON('mascotas');

const solicitudes = await leerJSON('solicitudes');



let cambios = false;



  mascotas.forEach(mascota => {

const solicitudesMascota = solicitudes.filter(

      s => String(s.mascotaId) === String(mascota.id)

    );



const tieneAprobada = solicitudesMascota.some(

      s => s.estado === 'Aprobada'

    );



const tienePendiente = solicitudesMascota.some(

      s => s.estado === 'Pendiente'

    );



let nuevoEstado = mascota.estado;



// Una aprobación tiene prioridad sobre otros estados.

    if (tieneAprobada) {

      nuevoEstado = 'Adoptado';

    } else if (tienePendiente) {

      nuevoEstado = 'Pendiente';

    } else if (mascota.estado === 'Pendiente') {

      nuevoEstado = 'Activo';

    }



    if (mascota.estado !== nuevoEstado) {

      mascota.estado = nuevoEstado;

      cambios = true;



      console.log(

        `Mascota ${mascota.nombre}: ${nuevoEstado}`

      );

    }

  });



  if (cambios) {

    await guardarJSON('mascotas', mascotas);

    console.log('Estados de mascotas sincronizados.');

  } else {

    console.log('Los estados de las mascotas ya están sincronizados.');

  }

}



// Ejecutar sincronización al iniciar.

// Se ejecuta al arrancar, después de comprobar la conexión con Neon.



// ==========================================

// PÁGINAS

// ==========================================



app.get('/refugio.html', (req, res) => {
  // El registro administrativo de refugios no es una opción para adoptantes.
  if (!req.usuario) return res.redirect('/acceso.html');
  if (req.usuario.rol === 'adoptante') return res.redirect('/panel-adoptante.html');
  return res.redirect('/panel-refugio.html');
});



// ==========================================

// MASCOTAS

// ==========================================



// Consultar mascotas.

app.get('/api/mascotas', async (req, res) => {

  try {

    res.json(await leerJSON('mascotas'));

  } catch (error) {

    enviarError(res, error);

  }

});



// Registrar mascota.

app.post('/api/mascotas', exigirRol('refugio'), serializarEscrituras, (req, res, next) => {
  subirFoto.fields([{ name: 'fotografia', maxCount: 1 }, { name: 'fotografias', maxCount: 6 }])(req, res, (error) => {
    if (error) return enviarError(res, error, 400);
    next();
  });
}, async (req, res) => {
  const archivosFoto = [...(req.files?.fotografias || []), ...(req.files?.fotografia || [])];
  const recursosCloudinary = [];
  try {
    const {
      nombre, especie, tamano, edad, descripcion, refugioId,
      sexo, edadDetalle, estadoSalud, vacunacion, esterilizado,
      personalidad, requisitosAdopcion
    } = req.body || {};

    if (archivosFoto.length > 6) {
      return res.status(400).json({ error: 'Puedes subir un máximo de 6 fotografías por mascota.' });
    }

    const opcionesMascota = {
      sexo: ['Macho', 'Hembra', 'No especificado'],
      estadoSalud: ['Saludable', 'En tratamiento', 'Condición especial', 'No especificado'],
      vacunacion: ['Al día', 'Pendiente', 'No se sabe', 'No especificado'],
      esterilizado: ['Sí', 'No', 'No se sabe', 'No especificado']
    };
    const datosComplementarios = {
      sexo: String(sexo || 'No especificado').trim(),
      edadDetalle: String(edadDetalle || '').trim(),
      estadoSalud: String(estadoSalud || 'No especificado').trim(),
      vacunacion: String(vacunacion || 'No especificado').trim(),
      esterilizado: String(esterilizado || 'No especificado').trim(),
      personalidad: String(personalidad || '').trim(),
      requisitosAdopcion: String(requisitosAdopcion || '').trim()
    };

    if (Object.entries(opcionesMascota).some(([campo, valores]) => !valores.includes(datosComplementarios[campo]))) {
      return res.status(400).json({ error: 'Uno de los datos complementarios de la mascota no es válido.' });
    }
    if (datosComplementarios.edadDetalle.length > 40 || datosComplementarios.personalidad.length > 300 || datosComplementarios.requisitosAdopcion.length > 300) {
      return res.status(400).json({ error: 'La edad detallada admite 40 caracteres y la personalidad/requisitos hasta 300 caracteres.' });
    }
    if (!nombre || !String(nombre).trim() || !especie || !refugioId) {
      return res.status(400).json({ error: 'El nombre, la especie y el refugio son obligatorios.' });
    }

    const refugios = await leerJSON('refugios');
    const refugio = buscarPorId(refugios, refugioId);
    if (!refugio) return res.status(404).json({ error: 'El refugio seleccionado no existe.' });
    if (String(refugio.id) !== String(req.usuario.refugioId)) {
      return res.status(403).json({ error: 'Solo puedes publicar mascotas para tu propio refugio.' });
    }

    // Primero se suben las fotos; si la escritura de Neon falla, se retiran de Cloudinary.
    for (const archivo of archivosFoto) {
      recursosCloudinary.push(await subirBufferCloudinary(archivo, 'patitas/mascotas'));
    }
    const urlsFotografias = recursosCloudinary.map(r => r.url);
    const idsFotografias = recursosCloudinary.map(r => r.publicId);
    const mascotas = await leerJSON('mascotas');
    const nuevaMascota = {
      id: generarId(),
      nombre: nombre.trim(),
      especie,
      tamano: tamano || 'No especificado',
      edad: edad || 'No especificada',
      descripcion: String(descripcion || '').trim(),
      sexo: datosComplementarios.sexo,
      edadDetalle: datosComplementarios.edadDetalle,
      estadoSalud: datosComplementarios.estadoSalud,
      vacunacion: datosComplementarios.vacunacion,
      esterilizado: datosComplementarios.esterilizado,
      personalidad: datosComplementarios.personalidad,
      requisitosAdopcion: datosComplementarios.requisitosAdopcion,
      refugioId: refugio.id,
      refugioNombre: refugio.nombre,
      fotografia: urlsFotografias[0] || '',
      fotografias: urlsFotografias,
      fotografiaPublicId: idsFotografias[0] || '',
      fotografiasPublicIds: idsFotografias,
      estado: 'Activo',
      fechaRegistro: new Date().toISOString()
    };
    mascotas.push(nuevaMascota);
    await guardarJSON('mascotas', mascotas);

    res.status(201).json({ mensaje: 'Mascota registrada correctamente.', mascota: nuevaMascota });
  } catch (error) {
    await eliminarRecursosCloudinary(recursosCloudinary.map(r => r.publicId));
    enviarError(res, error);
  }
});

// Eliminar mascota. Solo para mantenimiento.

app.delete('/api/mascotas/:id', exigirRol('refugio'), serializarEscrituras, async (req, res) => {

  try {

const mascotas = await leerJSON('mascotas');



const indice = mascotas.findIndex(

      m => String(m.id) === String(req.params.id)

    );



    if (indice === -1) {

return res.status(404).json({

        error: 'Mascota no encontrada.'

      });

    }



    if (String(mascotas[indice].refugioId) !== String(req.usuario.refugioId)) {
      return res.status(403).json({ error: 'Solo puedes eliminar mascotas de tu propio refugio.' });
    }

    const mascotaEliminada = mascotas[indice];
    mascotas.splice(indice, 1);
    await guardarJSON('mascotas', mascotas);
    const idsFotos = Array.isArray(mascotaEliminada.fotografiasPublicIds)
      ? mascotaEliminada.fotografiasPublicIds
      : [mascotaEliminada.fotografiaPublicId];
    await eliminarRecursosCloudinary(idsFotos);

    res.json({ mensaje: 'Mascota eliminada correctamente.' });



  } catch (error) {

    enviarError(res, error);

  }

});



// ==========================================

// SOLICITUDES

// ==========================================



// Consultar solicitudes.

app.get('/api/solicitudes', exigirRol('refugio'), async (req, res) => {

  try {
    const mascotas = await leerJSON('mascotas');
    const idsMascotas = new Set(mascotas.filter(m => String(m.refugioId) === String(req.usuario.refugioId)).map(m => String(m.id)));
    const solicitudesPropias = (await leerJSON('solicitudes')).filter(s => idsMascotas.has(String(s.mascotaId)));
    res.json(solicitudesPropias);

  } catch (error) {

    enviarError(res, error);

  }

});



// Registrar solicitud.

app.post('/api/solicitudes', exigirRol('adoptante'), serializarEscrituras, async (req, res) => {

  try {

const {

      mascotaId,

      mascotaNombre,

      nombre,

      telefono,

      razon

    } = req.body;



    if (!mascotaId || !nombre || !telefono || !razon) {

return res.status(400).json({

        error: 'Completa todos los campos de la solicitud.'

      });

    }



const mascotas = await leerJSON('mascotas');

const solicitudes = await leerJSON('solicitudes');



const mascota = buscarPorId(mascotas, mascotaId);



    if (!mascota) {

return res.status(404).json({

        error: 'La mascota no existe.'

      });

    }



    if (mascota.estado !== 'Activo') {

return res.status(409).json({

        error: 'Esta mascota ya no está disponible para adopción.'

      });

    }



const solicitudPendiente = solicitudes.some(s =>

      String(s.mascotaId) === String(mascotaId) &&

      s.estado === 'Pendiente'

    );



    if (solicitudPendiente) {

return res.status(409).json({

        error: 'Esta mascota ya tiene una solicitud pendiente.'

      });

    }



const nuevaSolicitud = {

      id: generarId(),

      mascotaId: mascota.id,

      mascotaNombre: mascotaNombre || mascota.nombre,

      nombre: nombre.trim(),

      nombreAdoptante: nombre.trim(),

      telefono: telefono.trim(),

      razon: razon.trim(),

      mensaje: razon.trim(),

      refugioId: mascota.refugioId || null,

      refugioNombre: mascota.refugioNombre || 'Sin refugio asignado',

      adoptanteId: req.usuario.id,
      adoptanteEmail: req.usuario.email,
      estado: 'Pendiente',
      fechaEnvio: new Date().toISOString(),

      fecha: new Date().toLocaleDateString('es-MX')

    };



// Actualizar la mascota existente, sin duplicarla.

    mascota.estado = 'Pendiente';



    solicitudes.push(nuevaSolicitud);



    await guardarMultiples({ mascotas, solicitudes });



    res.status(201).json({

      mensaje: 'Solicitud registrada correctamente.',

      solicitud: nuevaSolicitud

    });



  } catch (error) {

    enviarError(res, error);

  }

});



// Aprobar o rechazar solicitud.

app.patch('/api/solicitudes/:id', exigirRol('refugio'), serializarEscrituras, async (req, res) => {

  try {

const { estado } = req.body;



    if (!['Aprobada', 'Rechazada'].includes(estado)) {

return res.status(400).json({

        error: 'El estado debe ser Aprobada o Rechazada.'

      });

    }



const solicitudes = await leerJSON('solicitudes');

const mascotas = await leerJSON('mascotas');



const solicitud = buscarPorId(solicitudes, req.params.id);



    if (!solicitud) {

return res.status(404).json({

        error: 'Solicitud no encontrada.'

      });

    }



    if (solicitud.estado !== 'Pendiente') {

return res.status(409).json({

        error: 'Esta solicitud ya fue atendida.'

      });

    }



const mascota = buscarPorId(mascotas, solicitud.mascotaId);



    if (!mascota) {

return res.status(404).json({

        error: 'No se encontró la mascota relacionada con la solicitud.'

      });

    }

    if (String(mascota.refugioId) !== String(req.usuario.refugioId)) {
      return res.status(403).json({ error: 'Esta solicitud no pertenece a tu refugio.' });
    }



// Evitar aprobar otra solicitud si ya existe una aprobación.

const otraAprobada = solicitudes.some(s =>

      String(s.mascotaId) === String(mascota.id) &&

      s.estado === 'Aprobada' &&

      String(s.id) !== String(solicitud.id)

    );



    if (otraAprobada && estado === 'Aprobada') {

return res.status(409).json({

        error: 'Esta mascota ya tiene otra solicitud aprobada.'

      });

    }



    solicitud.estado = estado;

    solicitud.fechaRespuesta = new Date().toISOString();



    if (estado === 'Aprobada') {

      mascota.estado = 'Adoptado';

    } else {

// Si queda otra solicitud pendiente, conservar ese estado.

const quedanPendientes = solicitudes.some(s =>

        String(s.mascotaId) === String(mascota.id) &&

        s.estado === 'Pendiente' &&

        String(s.id) !== String(solicitud.id)

      );



      mascota.estado = quedanPendientes ? 'Pendiente' : 'Activo';

    }



    await guardarMultiples({ mascotas, solicitudes });



    console.log('-----------------------------------');

    console.log('SOLICITUD ACTUALIZADA:', solicitud.id);

    console.log('MASCOTA:', mascota.nombre);

    console.log('ESTADO DE SOLICITUD:', solicitud.estado);

    console.log('ESTADO DE MASCOTA:', mascota.estado);

    console.log('-----------------------------------');



    res.json({

      mensaje: estado === 'Aprobada'

        ? 'Solicitud aprobada. La mascota fue marcada como adoptada.'

        : 'Solicitud rechazada. Se actualizó la disponibilidad de la mascota.',

      solicitud,

      mascota

    });



  } catch (error) {

    enviarError(res, error);

  }

});



// ==========================================

// REFUGIOS

// ==========================================



// Consultar refugios.

app.get('/api/refugios', async (req, res) => {

  try {

    res.json((await leerJSON('refugios')).map(refugioParaCliente));

  } catch (error) {

    enviarError(res, error);

  }

});



// Registrar refugio.

app.post('/api/refugios', exigirRol('refugio'), serializarEscrituras, (req, res, next) => {
  subirFoto.single('fotografia')(req, res, (error) => {
    if (error) return enviarError(res, error, 400);
    next();
  });
}, async (req, res) => {
  let fotoCloudinary = null;
  try {
    const { nombre, telefono, correo, descripcion, latitud, longitud } = req.body || {};
    const nombreLimpio = String(nombre || '').trim();
    const telefonoLimpio = String(telefono || '').trim();
    const lat = Number(latitud);
    const lng = Number(longitud);

    if (nombreLimpio.length < 2) return res.status(400).json({ error: 'El nombre del refugio debe tener al menos 2 caracteres.' });
    if (String(latitud ?? '').trim() === '' || String(longitud ?? '').trim() === '' ||
        !Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return res.status(400).json({ error: 'Selecciona la ubicación exacta del refugio en el mapa.' });
    }
    if (!/^\d{10}$/.test(telefonoLimpio)) {
      return res.status(400).json({ error: 'El teléfono debe contener exactamente 10 dígitos numéricos.' });
    }

    const direccionMapa = await geocodificarCoordenadas(lat, lng);
    if (req.file) fotoCloudinary = await subirBufferCloudinary(req.file, 'patitas/refugios');

    const refugios = await leerJSON('refugios');
    const nuevoRefugio = {
      id: generarId(),
      nombre: nombreLimpio,
      ubicacion: direccionMapa,
      direccionMapa,
      direccionFuente: 'mapa',
      telefono: telefonoLimpio,
      correo: String(correo || '').trim(),
      descripcion: String(descripcion || '').trim(),
      fotografia: fotoCloudinary?.url || '',
      fotografiaPublicId: fotoCloudinary?.publicId || '',
      latitud: lat,
      longitud: lng,
      fechaRegistro: new Date().toISOString()
    };
    refugios.push(nuevoRefugio);
    await guardarJSON('refugios', refugios);
    res.status(201).json({ mensaje: 'Refugio registrado con la dirección obtenida del mapa.', refugio: refugioParaCliente(nuevoRefugio) });
  } catch (error) {
    if (fotoCloudinary?.publicId) await eliminarRecursosCloudinary([fotoCloudinary.publicId]);
    enviarError(res, error, 502);
  }
});

// Actualizar la ficha de una mascota, solo por el refugio propietario.
app.patch('/api/auth/refugio/mascotas/:id/ficha', exigirRol('refugio'), serializarEscrituras, async (req, res) => {
  try {
    const mascotas = await leerJSON('mascotas');
    const mascota = buscarPorId(mascotas, req.params.id);
    if (!mascota) return res.status(404).json({ error: 'Mascota no encontrada.' });
    if (String(mascota.refugioId) !== String(req.usuario.refugioId)) {
      return res.status(403).json({ error: 'No puedes editar una mascota que pertenece a otro refugio.' });
    }

    const datos = req.body || {};
    const opciones = {
      sexo: ['Macho', 'Hembra', 'No especificado'],
      estadoSalud: ['Saludable', 'En tratamiento', 'Condición especial', 'No especificado'],
      vacunacion: ['Al día', 'Pendiente', 'No se sabe', 'No especificado'],
      esterilizado: ['Sí', 'No', 'No se sabe', 'No especificado']
    };
    for (const [campo, valores] of Object.entries(opciones)) {
      const valor = String(datos[campo] || 'No especificado').trim();
      if (!valores.includes(valor)) return res.status(400).json({ error: `El valor de ${campo} no es válido.` });
      mascota[campo] = valor;
    }

    const edadDetalle = String(datos.edadDetalle || '').trim();
    const personalidad = String(datos.personalidad || '').trim();
    const requisitosAdopcion = String(datos.requisitosAdopcion || '').trim();
    if (edadDetalle.length > 40 || personalidad.length > 300 || requisitosAdopcion.length > 300) {
      return res.status(400).json({ error: 'La edad detallada admite 40 caracteres y la personalidad/requisitos hasta 300 caracteres.' });
    }
    mascota.edadDetalle = edadDetalle;
    mascota.personalidad = personalidad;
    mascota.requisitosAdopcion = requisitosAdopcion;
    mascota.fechaActualizacionFicha = new Date().toISOString();
    await guardarJSON('mascotas', mascotas);
    res.json({ mensaje: 'La ficha de la mascota se actualizó correctamente.', mascota });
  } catch (error) {
    enviarError(res, error);
  }
});


// Agregar fotografías adicionales a una mascota del refugio autenticado.
app.post('/api/auth/refugio/mascotas/:id/fotografias', exigirRol('refugio'), serializarEscrituras, (req, res, next) => {
  subirFoto.array('fotografias', 6)(req, res, (error) => {
    if (error) return enviarError(res, error, 400);
    next();
  });
}, async (req, res) => {
  const archivos = req.files || [];
  const recursosNuevos = [];
  try {
    const mascotas = await leerJSON('mascotas');
    const mascota = buscarPorId(mascotas, req.params.id);
    if (!mascota) return res.status(404).json({ error: 'Mascota no encontrada.' });
    if (String(mascota.refugioId) !== String(req.usuario.refugioId)) {
      return res.status(403).json({ error: 'No puedes modificar las fotografías de otra mascota.' });
    }
    const actuales = fotografiasDeMascota(mascota);
    if (!archivos.length) return res.status(400).json({ error: 'Selecciona al menos una fotografía.' });
    if (actuales.length + archivos.length > 6) {
      return res.status(400).json({ error: `Esta mascota ya tiene ${actuales.length} fotografía(s). El máximo es 6.` });
    }

    for (const archivo of archivos) {
      recursosNuevos.push(await subirBufferCloudinary(archivo, 'patitas/mascotas'));
    }
    const idsActuales = Array.isArray(mascota.fotografiasPublicIds) ? mascota.fotografiasPublicIds : [];
    mascota.fotografias = [...actuales, ...recursosNuevos.map(r => r.url)];
    mascota.fotografiasPublicIds = [...idsActuales, ...recursosNuevos.map(r => r.publicId)];
    mascota.fotografia = mascota.fotografias[0] || '';
    mascota.fotografiaPublicId = mascota.fotografiasPublicIds[0] || '';
    mascota.fechaActualizacionFotos = new Date().toISOString();
    await guardarJSON('mascotas', mascotas);
    res.json({ mensaje: 'Fotografías agregadas correctamente.', fotografias: mascota.fotografias });
  } catch (error) {
    await eliminarRecursosCloudinary(recursosNuevos.map(r => r.publicId));
    enviarError(res, error);
  }
});

// Retirar una fotografía de una mascota del refugio autenticado.
app.delete('/api/auth/refugio/mascotas/:id/fotografias/:indice', exigirRol('refugio'), serializarEscrituras, async (req, res) => {
  try {
    const indice = Number(req.params.indice);
    const mascotas = await leerJSON('mascotas');
    const mascota = buscarPorId(mascotas, req.params.id);
    if (!mascota) return res.status(404).json({ error: 'Mascota no encontrada.' });
    if (String(mascota.refugioId) !== String(req.usuario.refugioId)) return res.status(403).json({ error: 'No puedes modificar las fotografías de otra mascota.' });

    const actuales = fotografiasDeMascota(mascota);
    if (!Number.isInteger(indice) || indice < 0 || indice >= actuales.length) return res.status(400).json({ error: 'Índice de fotografía no válido.' });
    if (actuales.length <= 1) return res.status(409).json({ error: 'Conserva al menos una fotografía. Puedes reemplazarla agregando otra antes de eliminarla.' });

    const [retirada] = actuales.splice(indice, 1);
    const idsActuales = Array.isArray(mascota.fotografiasPublicIds) ? [...mascota.fotografiasPublicIds] : [];
    const [idRetirado] = idsActuales.splice(indice, 1);
    mascota.fotografias = actuales;
    mascota.fotografiasPublicIds = idsActuales;
    mascota.fotografia = actuales[0] || '';
    mascota.fotografiaPublicId = idsActuales[0] || '';
    await guardarJSON('mascotas', mascotas);

    if (idRetirado) {
      await eliminarRecursosCloudinary([idRetirado]);
    } else if (String(retirada).startsWith('/uploads/')) {
      const nombreArchivo = path.basename(retirada);
      const archivoCompleto = path.join(UPLOADS_DIR, nombreArchivo);
      if (archivoCompleto.startsWith(UPLOADS_DIR + path.sep) && fs.existsSync(archivoCompleto)) {
        try { fs.unlinkSync(archivoCompleto); } catch (errorArchivo) { console.warn('No se pudo retirar archivo físico:', errorArchivo.message); }
      }
    }
    res.json({ mensaje: 'Fotografía retirada.', fotografias: actuales });
  } catch (error) { enviarError(res, error); }
});

// Actualizar la ubicación exacta del refugio asociado a la sesión.
app.patch('/api/auth/refugio/ubicacion', exigirRol('refugio'), serializarEscrituras, async (req, res) => {
  try {
    const lat = Number(req.body?.latitud);
    const lng = Number(req.body?.longitud);
    if (String(req.body?.latitud ?? '').trim() === '' || String(req.body?.longitud ?? '').trim() === '' ||
        !Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return res.status(400).json({ error: 'Selecciona una ubicación válida en el mapa.' });
    }

    const direccionMapa = await geocodificarCoordenadas(lat, lng);
    const refugios = await leerJSON('refugios');
    const refugio = buscarPorId(refugios, req.usuario.refugioId);
    if (!refugio) return res.status(404).json({ error: 'No se encontró el refugio vinculado a tu cuenta.' });

    // Reemplaza la ubicación anterior escrita manualmente por la dirección derivada del mapa.
    refugio.latitud = lat;
    refugio.longitud = lng;
    refugio.ubicacion = direccionMapa;
    refugio.direccionMapa = direccionMapa;
    refugio.direccionFuente = 'mapa';
    refugio.fechaActualizacionUbicacion = new Date().toISOString();
    await guardarJSON('refugios', refugios);
    res.json({ mensaje: 'Ubicación guardada. La dirección ahora corresponde al punto seleccionado en el mapa.', refugio: refugioParaCliente(refugio) });
  } catch (error) {
    enviarError(res, error, 502);
  }
});


// Consultar un refugio.

app.get('/api/refugios/:id', async (req, res) => {

  try {

const refugios = await leerJSON('refugios');

const refugio = buscarPorId(refugios, req.params.id);



    if (!refugio) {

return res.status(404).json({

        error: 'Refugio no encontrado.'

      });

    }



    res.json(refugioParaCliente(refugio));



  } catch (error) {

    enviarError(res, error);

  }

});



// Consultar mascotas de un refugio.

app.get('/api/refugios/:id/mascotas', async (req, res) => {

  try {

const refugios = await leerJSON('refugios');

const refugio = buscarPorId(refugios, req.params.id);



    if (!refugio) {

return res.status(404).json({

        error: 'Refugio no encontrado.'

      });

    }



const mascotas = await leerJSON('mascotas');



const mascotasDelRefugio = mascotas.filter(m =>

      String(m.refugioId) === String(req.params.id)

    );



    res.json(mascotasDelRefugio);



  } catch (error) {

    enviarError(res, error);

  }

});



// Consultar solicitudes de un refugio.

app.get('/api/refugios/:id/solicitudes', exigirRol('refugio'), async (req, res) => {

  try {

const refugios = await leerJSON('refugios');

const refugio = buscarPorId(refugios, req.params.id);



    if (!refugio) {

return res.status(404).json({

        error: 'Refugio no encontrado.'

      });

    }



if (String(refugio.id) !== String(req.usuario.refugioId)) {
      return res.status(403).json({ error: 'No puedes consultar solicitudes de otro refugio.' });
    }

    const mascotas = await leerJSON('mascotas');

const solicitudes = await leerJSON('solicitudes');



const idsMascotas = mascotas

      .filter(m =>

        String(m.refugioId) === String(req.params.id)

      )

      .map(m => String(m.id));



const solicitudesDelRefugio = solicitudes.filter(s =>

      idsMascotas.includes(String(s.mascotaId))

    );



    res.json(solicitudesDelRefugio);



  } catch (error) {

    enviarError(res, error);

  }

});



// ==========================================
// PÁGINAS DE ACCESO Y PANELES PROTEGIDOS
// ==========================================

app.get('/solicitudes.html', (req, res) => {
  if (!req.usuario || req.usuario.rol !== 'refugio') return res.redirect('/acceso.html?rol=refugio');
  res.sendFile(path.join(__dirname, 'solicitudes.html'));
});

app.get('/publicar.html', (req, res) => {
  if (!req.usuario || req.usuario.rol !== 'refugio') return res.redirect('/acceso.html?rol=refugio');
  res.sendFile(path.join(__dirname, 'publicar.html'));
});

app.get('/panel-refugio.html', (req, res) => {
  if (!req.usuario) return res.redirect('/acceso.html?rol=refugio');
  if (req.usuario.rol !== 'refugio') return res.redirect('/acceso.html?rol=refugio');
  res.sendFile(path.join(__dirname, 'panel-refugio.html'));
});

app.get('/panel-adoptante.html', (req, res) => {
  if (!req.usuario) return res.redirect('/acceso.html?rol=adoptante');
  if (req.usuario.rol !== 'adoptante') return res.redirect('/acceso.html?rol=adoptante');
  res.sendFile(path.join(__dirname, 'panel-adoptante.html'));
});

// Compatibilidad temporal: sirve fotos antiguas que aún tengan rutas /uploads/. Las nuevas van a Cloudinary.
app.use('/uploads', express.static(UPLOADS_DIR, { maxAge: '1h' }));

// Archivos públicos del sitio. Las páginas de panel se sirven arriba con control de sesión.
// Solo se publican páginas y recursos expresamente permitidos.
// No usar express.static(__dirname): expondría JSON, package files y node_modules.
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/index.html', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/acceso.html', (req, res) => res.sendFile(path.join(__dirname, 'acceso.html')));
app.get('/mascotas.html', (req, res) => res.sendFile(path.join(__dirname, 'mascotas.html')));
app.get('/estilos.css', (req, res) => res.sendFile(path.join(__dirname, 'estilos.css')));
app.get('/script.js', (req, res) => res.sendFile(path.join(__dirname, 'script.js')));

// Endpoint de salud para comprobar que el servicio está activo en la nube.
app.get('/healthz', async (req, res) => {
  try {
    const db = await probarConexion();
    res.status(200).json({ status: 'ok', database: db.base_datos });
  } catch (error) {
    res.status(503).json({ status: 'error', error: 'Base de datos no disponible.' });
  }
});

// Bloquear explícitamente archivos y carpetas que nunca deben exponerse.
app.use((req, res, next) => {
  const ruta = String(req.path || '');
  if (/(^|\/)\.env(?:\.|$)/i.test(ruta) ||
      /(^|\/)(?:node_modules|uploads|\.git)(?:\/|$)/i.test(ruta) ||
      /\.(?:json|lock|md|zip|log)$/i.test(ruta) ||
      /(?:^|\/)(?:server\.js|package\.json)$/i.test(ruta)) {
    return res.status(404).json({ error: 'Recurso no encontrado.' });
  }
  next();
});

// ==========================================
// INICIAR SERVIDOR
// ==========================================

async function iniciarServidor() {
  try {
    const conexion = await probarConexion();
    console.log(`Conexión con PostgreSQL establecida: ${conexion.base_datos}`);
    await prepararTablaSesiones();
    console.log('Sesiones persistentes preparadas en PostgreSQL.');
    await sincronizarEstadosMascotas();

    app.listen(PORT, () => {
      console.log('====================================');
      console.log('🐾 PATITAS - SERVIDOR ACTIVO');
      console.log(`http://localhost:${PORT}`);
      console.log('Datos activos: Neon PostgreSQL');
      console.log('====================================');
    });
  } catch (error) {
    console.error('No se pudo iniciar Patitas. Verifica DATABASE_URL y la conexión con Neon.');
    console.error(error.message);
    process.exitCode = 1;
    await cerrarConexion().catch(() => undefined);
  }
}

iniciarServidor();