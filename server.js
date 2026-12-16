

const express = require('express');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');

const fs = require('fs');

const path = require('path');

const crypto = require('crypto');
const https = require('https');
require('dotenv').config();
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const { pool, leerColeccion: leerColeccionDB, guardarColecciones, probarConexion, cerrarConexion } = require('./db');



const app = express();

// Render funciona detrás de un proxy HTTPS. Se confía únicamente en el primer proxy.
app.set('trust proxy', 1);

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

function normalizarProductosApoyo(valor) {
  const elementos = Array.isArray(valor)
    ? valor
    : String(valor ?? '').split(/[\n,;]+/);
  const productos = [...new Set(elementos.map(x => String(x ?? '').trim()).filter(Boolean))];
  if (productos.length > 8 || productos.some(x => x.length > 80)) {
    const error = new Error('Registra hasta 8 productos sugeridos, con un máximo de 80 caracteres cada uno.');
    error.statusCode = 400;
    throw error;
  }
  return productos;
}

function fotografiasDeMascota(mascota) {
  const lista = Array.isArray(mascota?.fotografias) ? mascota.fotografias : [];
  const principal = mascota?.fotografia || mascota?.imagen || mascota?.foto || '';
  return [...new Set([principal, ...lista].filter(Boolean))].slice(0, 6);
}

// Los expedientes médicos son privados: nunca deben viajar en respuestas públicas.
function mascotaParaClientePublica(mascota) {
  const { historialMedico, fechaActualizacionMedica, ...datosPublicos } = mascota || {};
  return datosPublicos;
}

// ==========================================

// CONFIGURACIÓN

// ==========================================



// Cabeceras de seguridad. Se deja CSP para una fase posterior, después de revisar
// todos los recursos externos (Leaflet, OpenStreetMap y Cloudinary) para no romper la interfaz.
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  // OpenStreetMap necesita recibir Referer desde páginas web.
  // Esta política envía solo el origen al solicitar recursos de otro sitio.
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' }
}));

app.use(express.json({ limit: '100kb' }));

// Limita peticiones que modifican datos a solicitudes iniciadas desde el mismo sitio.
// Los formularios de Patitas usan fetch en el mismo dominio y envían Origin.
function protegerContraCSRF(req, res, next) {
  const metodosConCambios = ['POST', 'PUT', 'PATCH', 'DELETE'];
  if (!req.path.startsWith('/api/') || !metodosConCambios.includes(req.method)) return next();

  const origenEsperado = `${req.protocol}://${req.get('host')}`;
  const origen = req.get('origin');
  const referente = req.get('referer');
  let origenRecibido = '';

  try {
    if (origen) origenRecibido = new URL(origen).origin;
    else if (referente) origenRecibido = new URL(referente).origin;
  } catch {
    return res.status(403).json({ error: 'No se pudo verificar el origen de la solicitud.' });
  }

  if (!origenRecibido || origenRecibido !== origenEsperado) {
    return res.status(403).json({ error: 'Solicitud bloqueada por seguridad. Recarga Patitas e inténtalo nuevamente.' });
  }
  next();
}
app.use(protegerContraCSRF);

// Los intentos fallidos de acceso se limitan por dirección IP.
const limiteLogin = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { error: 'Demasiados intentos de inicio de sesión. Espera 15 minutos e inténtalo de nuevo.' }
});

// Evita registros automatizados masivos desde una misma dirección IP.
const limiteRegistro = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Se alcanzó el límite de registros. Inténtalo nuevamente dentro de una hora.' }
});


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
app.post('/api/auth/registro', limiteRegistro, serializarEscrituras, async (req, res) => {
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

app.post('/api/auth/login', limiteLogin, async (req, res) => {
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
    res.json({ ids, mascotas: mascotas.map(mascotaParaClientePublica) });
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


function errorDeSolicitud(mensaje) {
  const error = new Error(mensaje);
  error.statusCode = 400;
  return error;
}

function validarUrlContacto(valor, nombreCampo) {
  const texto = String(valor || '').trim();
  if (!texto) return '';
  if (texto.length > 300) throw errorDeSolicitud(`${nombreCampo} no puede superar 300 caracteres.`);
  let url;
  try { url = new URL(texto); } catch { throw errorDeSolicitud(`${nombreCampo} debe ser una URL completa que comience con https://.`); }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw errorDeSolicitud(`${nombreCampo} debe usar HTTPS y no incluir credenciales.`);
  }
  return url.toString();
}

function parsearCSVPatitas(texto) {
  const contenido = String(texto || '').replace(/^\uFEFF/, '');
  if (!contenido.trim()) throw errorDeSolicitud('El archivo CSV está vacío.');
  if (Buffer.byteLength(contenido, 'utf8') > 90000) throw errorDeSolicitud('El CSV supera el límite de 90 KB.');
  const primeraLinea = contenido.split(/\r?\n/, 1)[0] || '';
  const contarSeparadores = (linea, separador) => {
    let dentro = false, total = 0;
    for (let i = 0; i < linea.length; i++) {
      if (linea[i] === '"') {
        if (dentro && linea[i + 1] === '"') i++;
        else dentro = !dentro;
      } else if (!dentro && linea[i] === separador) total++;
    }
    return total;
  };
  const delimitador = contarSeparadores(primeraLinea, ';') > contarSeparadores(primeraLinea, ',') ? ';' : ',';
  const filas = [];
  let fila = [], campo = '', dentro = false;
  for (let i = 0; i < contenido.length; i++) {
    const c = contenido[i];
    if (c === '"') {
      if (dentro && contenido[i + 1] === '"') { campo += '"'; i++; }
      else dentro = !dentro;
    } else if (c === delimitador && !dentro) {
      fila.push(campo); campo = '';
    } else if ((c === '\n' || c === '\r') && !dentro) {
      if (c === '\r' && contenido[i + 1] === '\n') i++;
      fila.push(campo); campo = '';
      if (fila.some(v => String(v).trim() !== '')) filas.push(fila);
      fila = [];
    } else campo += c;
  }
  fila.push(campo);
  if (fila.some(v => String(v).trim() !== '')) filas.push(fila);
  if (dentro) throw errorDeSolicitud('Hay comillas sin cerrar en el CSV.');
  if (filas.length < 2) throw errorDeSolicitud('El CSV debe incluir encabezados y al menos una mascota.');
  const normalizar = v => String(v || '').trim().toLocaleLowerCase('es').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '');
  const encabezados = filas[0].map(normalizar);
  const alias = {
    nombre: ['nombre'], especie: ['especie'], tamano: ['tamano'], etapa: ['etapa', 'etapadevida'],
    edadanios: ['edadanios', 'anios', 'anos'], edadmeses: ['edadmeses', 'meses'], sexo: ['sexo'], color: ['color'],
    pelaje: ['pelaje', 'tipodepelaje'], estadosalud: ['estadosalud', 'salud'], vacunacion: ['vacunacion'],
    desparasitacion: ['desparasitacion'], esterilizado: ['esterilizado', 'esterilizacion'], personalidad: ['personalidad'],
    descripcion: ['descripcion'], requisitosadopcion: ['requisitosadopcion', 'requisitos']
  };
  const indices = {};
  for (const [campo, variantes] of Object.entries(alias)) {
    indices[campo] = encabezados.findIndex(h => variantes.includes(h));
  }
  const requeridos = ['nombre','especie','tamano','edadanios','edadmeses','descripcion'];
  const faltantes = requeridos.filter(c => indices[c] < 0);
  if (faltantes.length) throw errorDeSolicitud(`Faltan columnas obligatorias: ${faltantes.join(', ')}.`);
  const datos = filas.slice(1).map((valores, i) => {
    const registro = { fila: i + 2 };
    for (const campo of Object.keys(alias)) registro[campo] = indices[campo] >= 0 ? String(valores[indices[campo]] ?? '').trim() : '';
    return registro;
  });
  if (datos.length > 100) throw errorDeSolicitud('Puedes importar un máximo de 100 mascotas por archivo.');
  return datos;
}

function validarFilaCSVPatitas(fila, refugio) {
  const errores = [];
  const nombre = String(fila.nombre || '').trim();
  const especie = String(fila.especie || '').trim();
  const tamano = String(fila.tamano || '').trim();
  const aniosTexto = String(fila.edadanios ?? '').trim();
  const mesesTexto = String(fila.edadmeses ?? '').trim();
  const descripcion = String(fila.descripcion || '').trim();
  const opciones = {
    sexo: ['Macho','Hembra','No especificado'],
    pelaje: ['Corto','Mediano','Largo','Rizado','Sin pelo','No especificado'],
    estadosalud: ['Saludable','En tratamiento','Condición especial','No especificado'],
    vacunacion: ['Completa','Incompleta','Ninguna','No se sabe','No especificado','Al día','Pendiente'],
    desparasitacion: ['Al día','Pendiente','No se sabe','No especificado'],
    esterilizado: ['Sí','No','No se sabe','No especificado']
  };
  if (nombre.length < 2 || nombre.length > 60) errores.push('nombre: usa entre 2 y 60 caracteres');
  if (!['Perro','Gato'].includes(especie)) errores.push('especie: debe ser Perro o Gato');
  if (!['Pequeño','Mediano','Grande'].includes(tamano)) errores.push('tamano: debe ser Pequeño, Mediano o Grande');
  if (!/^\d+$/.test(aniosTexto) || !/^\d+$/.test(mesesTexto)) errores.push('edad: indica años y meses con números');
  const anios = Number(aniosTexto), meses = Number(mesesTexto);
  if (/^\d+$/.test(aniosTexto) && (anios < 0 || anios > 40)) errores.push('edadAnios: debe estar entre 0 y 40');
  if (/^\d+$/.test(mesesTexto) && (meses < 0 || meses > 11)) errores.push('edadMeses: debe estar entre 0 y 11');
  if (descripcion.length < 5 || descripcion.length > 500) errores.push('descripcion: usa entre 5 y 500 caracteres');
  for (const [campo, valores] of Object.entries(opciones)) {
    if (fila[campo] && !valores.includes(fila[campo])) errores.push(`${campo}: valor no válido (${valores.join(' / ')})`);
  }
  if (String(fila.color || '').length > 50) errores.push('color: máximo 50 caracteres');
  if (String(fila.personalidad || '').length > 300) errores.push('personalidad: máximo 300 caracteres');
  if (String(fila.requisitosadopcion || '').length > 300) errores.push('requisitosAdopcion: máximo 300 caracteres');
  if (errores.length) return { fila: fila.fila, errores };
  const totalMeses = anios * 12 + meses;
  const etapa = String(fila.etapa || '').trim() || (totalMeses < 12 ? 'Cachorro' : totalMeses < 96 ? 'Adulto' : 'Senior');
  if (!['Cachorro','Adulto','Senior'].includes(etapa)) return { fila: fila.fila, errores: ['etapa: debe ser Cachorro, Adulto o Senior'] };
  const edadDetalle = `${anios} ${anios === 1 ? 'año' : 'años'} y ${meses} ${meses === 1 ? 'mes' : 'meses'}`;
  return { fila: fila.fila, errores: [], mascota: {
    id: generarId(), nombre, especie, tamano, edad: etapa, descripcion,
    sexo: fila.sexo || 'No especificado', edadAnios: anios, edadMeses: meses, edadMesesTotal: totalMeses, edadDetalle,
    color: fila.color || '', pelaje: fila.pelaje || 'No especificado', estadoSalud: fila.estadosalud || 'No especificado',
    vacunacion: fila.vacunacion || 'No especificado', desparasitacion: fila.desparasitacion || 'No especificado',
    esterilizado: fila.esterilizado || 'No especificado', personalidad: fila.personalidad || '',
    requisitosAdopcion: fila.requisitosadopcion || '', refugioId: refugio.id, refugioNombre: refugio.nombre,
    fotografia: '', fotografias: [], fotografiaPublicId: '', fotografiasPublicIds: [], historialMedico: [],
    estado: 'Activo', fechaRegistro: new Date().toISOString()
  }};
}



function buscarPorId(lista, id) {

return lista.find(

    elemento => String(elemento.id) === String(id)

  );

}



function enviarError(res, error, codigo = 500) {
  console.error('Error en Patitas:', error?.stack || error);
  const mensaje = codigo >= 500
    ? 'Ocurrió un error interno. Inténtalo nuevamente más tarde.'
    : (error?.message || 'No se pudo procesar la solicitud.');
  return res.status(codigo).json({ error: mensaje });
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

    res.json((await leerJSON('mascotas')).map(mascotaParaClientePublica));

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
      sexo, edadDetalle, edadAnios, edadMeses, color, pelaje, estadoSalud, vacunacion,
      desparasitacion, esterilizado, personalidad, requisitosAdopcion, productosApoyo
    } = req.body || {};

    if (archivosFoto.length > 6) {
      return res.status(400).json({ error: 'Puedes subir un máximo de 6 fotografías por mascota.' });
    }

    const opcionesMascota = {
      sexo: ['Macho', 'Hembra', 'No especificado'],
      pelaje: ['Corto', 'Mediano', 'Largo', 'Rizado', 'Sin pelo', 'No especificado'],
      estadoSalud: ['Saludable', 'En tratamiento', 'Condición especial', 'No especificado'],
      vacunacion: ['Completa', 'Incompleta', 'Ninguna', 'No se sabe', 'No especificado', 'Al día', 'Pendiente'],
      desparasitacion: ['Al día', 'Pendiente', 'No se sabe', 'No especificado'],
      esterilizado: ['Sí', 'No', 'No se sabe', 'No especificado']
    };
    const datosComplementarios = {
      sexo: String(sexo || 'No especificado').trim(),
      color: String(color || '').trim(),
      pelaje: String(pelaje || 'No especificado').trim(),
      estadoSalud: String(estadoSalud || 'No especificado').trim(),
      vacunacion: String(vacunacion || 'No especificado').trim(),
      desparasitacion: String(desparasitacion || 'No especificado').trim(),
      esterilizado: String(esterilizado || 'No especificado').trim(),
      personalidad: String(personalidad || '').trim(),
      requisitosAdopcion: String(requisitosAdopcion || '').trim()
    };

    if (Object.entries(opcionesMascota).some(([campo, valores]) => !valores.includes(datosComplementarios[campo]))) {
      return res.status(400).json({ error: 'Uno de los datos complementarios de la mascota no es válido.' });
    }

    let edadAniosNumero = null;
    let edadMesesNumero = null;
    let edadMesesTotal = null;
    let edadDetalleTexto = String(edadDetalle || '').trim();
    const aniosTexto = String(edadAnios ?? '').trim();
    const mesesTexto = String(edadMeses ?? '').trim();
    if (aniosTexto !== '' || mesesTexto !== '') {
      if (!/^\d+$/.test(aniosTexto) || !/^\d+$/.test(mesesTexto)) {
        return res.status(400).json({ error: 'La edad debe indicarse con años y meses numéricos.' });
      }
      edadAniosNumero = Number(aniosTexto);
      edadMesesNumero = Number(mesesTexto);
      if (!Number.isSafeInteger(edadAniosNumero) || edadAniosNumero < 0 || edadAniosNumero > 40 ||
          !Number.isSafeInteger(edadMesesNumero) || edadMesesNumero < 0 || edadMesesNumero > 11) {
        return res.status(400).json({ error: 'La edad debe estar entre 0 y 40 años, y entre 0 y 11 meses.' });
      }
      edadMesesTotal = edadAniosNumero * 12 + edadMesesNumero;
      edadDetalleTexto = `${edadAniosNumero} ${edadAniosNumero === 1 ? 'año' : 'años'} y ${edadMesesNumero} ${edadMesesNumero === 1 ? 'mes' : 'meses'}`;
    }

    if (edadDetalleTexto.length > 40 || datosComplementarios.color.length > 50 ||
        datosComplementarios.personalidad.length > 300 || datosComplementarios.requisitosAdopcion.length > 300) {
      return res.status(400).json({ error: 'La edad detallada admite 40 caracteres, el color 50 y la personalidad/requisitos 300.' });
    }

    const nombreLimpio = String(nombre || '').trim();
    const descripcionLimpia = String(descripcion || '').trim();
    const valoresEspecie = ['Perro', 'Gato'];
    const valoresTamano = ['Pequeño', 'Mediano', 'Grande'];
    const valoresEtapa = ['Cachorro', 'Adulto', 'Senior'];
    if (nombreLimpio.length < 2 || nombreLimpio.length > 60 ||
        !valoresEspecie.includes(especie) || !valoresTamano.includes(tamano) ||
        !valoresEtapa.includes(edad) || descripcionLimpia.length < 5 || descripcionLimpia.length > 500 || !refugioId) {
      return res.status(400).json({ error: 'Revisa el nombre, especie, tamaño, etapa de vida, descripción y refugio.' });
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
      nombre: nombreLimpio,
      especie,
      tamano: tamano || 'No especificado',
      edad: edad || 'No especificada',
      descripcion: descripcionLimpia,
      sexo: datosComplementarios.sexo,
      edadAnios: edadAniosNumero,
      edadMeses: edadMesesNumero,
      edadMesesTotal,
      edadDetalle: edadDetalleTexto,
      color: datosComplementarios.color,
      pelaje: datosComplementarios.pelaje,
      estadoSalud: datosComplementarios.estadoSalud,
      vacunacion: datosComplementarios.vacunacion,
      desparasitacion: datosComplementarios.desparasitacion,
      esterilizado: datosComplementarios.esterilizado,
      personalidad: datosComplementarios.personalidad,
      requisitosAdopcion: datosComplementarios.requisitosAdopcion,
      productosApoyo: normalizarProductosApoyo(productosApoyo),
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
    enviarError(res, error, error.statusCode || 500);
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
    if (mascotaEliminada.estado === 'Adoptado') return res.status(409).json({ error: 'No se puede eliminar una mascota que ya fue adoptada.' });
    const solicitudesMascota = (await leerJSON('solicitudes')).filter(s => String(s.mascotaId) === String(mascotaEliminada.id));
    if (solicitudesMascota.length) {
      return res.status(409).json({ error: 'No se puede eliminar esta mascota porque ya tiene solicitudes o historial de adopción. Puedes conservarla como Adoptada o consultar al administrador.' });
    }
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
      pelaje: ['Corto', 'Mediano', 'Largo', 'Rizado', 'Sin pelo', 'No especificado'],
      estadoSalud: ['Saludable', 'En tratamiento', 'Condición especial', 'No especificado'],
      vacunacion: ['Completa', 'Incompleta', 'Ninguna', 'No se sabe', 'No especificado', 'Al día', 'Pendiente'],
      desparasitacion: ['Al día', 'Pendiente', 'No se sabe', 'No especificado'],
      esterilizado: ['Sí', 'No', 'No se sabe', 'No especificado']
    };
    for (const [campo, valores] of Object.entries(opciones)) {
      const valor = String(datos[campo] || 'No especificado').trim();
      if (!valores.includes(valor)) return res.status(400).json({ error: `El valor de ${campo} no es válido.` });
      mascota[campo] = valor;
    }

    const personalidad = String(datos.personalidad || '').trim();
    const requisitosAdopcion = String(datos.requisitosAdopcion || '').trim();
    const color = String(datos.color || '').trim();
    if (color.length > 50 || personalidad.length > 300 || requisitosAdopcion.length > 300) {
      return res.status(400).json({ error: 'El color admite hasta 50 caracteres y la personalidad/requisitos hasta 300 caracteres.' });
    }
    mascota.color = color;

    const aniosTexto = String(datos.edadAnios ?? '').trim();
    const mesesTexto = String(datos.edadMeses ?? '').trim();
    const edadDetalleAnterior = String(datos.edadDetalle || '').trim();
    if (edadDetalleAnterior.length > 40) {
      return res.status(400).json({ error: 'La edad aproximada admite hasta 40 caracteres.' });
    }
    if (aniosTexto !== '' || mesesTexto !== '') {
      if (!/^\d+$/.test(aniosTexto) || !/^\d+$/.test(mesesTexto)) {
        return res.status(400).json({ error: 'La edad debe indicarse con años y meses numéricos.' });
      }
      const anios = Number(aniosTexto);
      const meses = Number(mesesTexto);
      if (!Number.isSafeInteger(anios) || anios < 0 || anios > 40 || !Number.isSafeInteger(meses) || meses < 0 || meses > 11) {
        return res.status(400).json({ error: 'La edad debe estar entre 0 y 40 años, y entre 0 y 11 meses.' });
      }
      mascota.edadAnios = anios;
      mascota.edadMeses = meses;
      mascota.edadMesesTotal = anios * 12 + meses;
      mascota.edadDetalle = `${anios} ${anios === 1 ? 'año' : 'años'} y ${meses} ${meses === 1 ? 'mes' : 'meses'}`;
    } else if (Object.prototype.hasOwnProperty.call(datos, 'edadDetalle')) {
      mascota.edadDetalle = edadDetalleAnterior;
      delete mascota.edadAnios;
      delete mascota.edadMeses;
      delete mascota.edadMesesTotal;
    }
    mascota.personalidad = personalidad;
    mascota.requisitosAdopcion = requisitosAdopcion;
    mascota.productosApoyo = normalizarProductosApoyo(datos.productosApoyo);
    mascota.fechaActualizacionFicha = new Date().toISOString();
    await guardarJSON('mascotas', mascotas);
    res.json({ mensaje: 'La ficha de la mascota se actualizó correctamente.', mascota });
  } catch (error) {
    enviarError(res, error, error.statusCode || 500);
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

// El refugio administra sus propios medios de contacto públicos.
app.patch('/api/auth/refugio/contacto', exigirRol('refugio'), serializarEscrituras, async (req, res) => {
  try {
    const refugios = await leerJSON('refugios');
    const refugio = buscarPorId(refugios, req.usuario.refugioId);
    if (!refugio) return res.status(404).json({ error: 'No se encontró el refugio vinculado a tu cuenta.' });
    const datos = req.body || {};
    const whatsapp = String(datos.whatsapp || '').replace(/\D/g, '');
    const correo = String(datos.correoContacto || '').trim().toLowerCase();
    if (whatsapp && !/^\d{10,15}$/.test(whatsapp)) return res.status(400).json({ error: 'WhatsApp debe incluir de 10 a 15 dígitos, con lada de país si corresponde.' });
    if (correo && (correo.length > 150 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo))) return res.status(400).json({ error: 'Escribe un correo de contacto válido.' });
    refugio.whatsapp = whatsapp;
    refugio.correoContacto = correo;
    refugio.facebook = validarUrlContacto(datos.facebook, 'Facebook');
    refugio.instagram = validarUrlContacto(datos.instagram, 'Instagram');
    refugio.sitioWeb = validarUrlContacto(datos.sitioWeb, 'Sitio web');
    const instruccionesApoyo = String(datos.instruccionesApoyo || '').trim();
    if (instruccionesApoyo.length > 600) return res.status(400).json({ error: 'Las instrucciones de apoyo admiten hasta 600 caracteres.' });
    refugio.instruccionesApoyo = instruccionesApoyo;
    refugio.fechaActualizacionContacto = new Date().toISOString();
    await guardarJSON('refugios', refugios);
    res.json({ mensaje: 'Los datos de contacto se actualizaron correctamente.', refugio: refugioParaCliente(refugio) });
  } catch (error) { enviarError(res, error, error.statusCode || 500); }
});

// Agregar una entrada al expediente médico. Solo el refugio propietario puede hacerlo.
app.post('/api/auth/refugio/mascotas/:id/historial-medico', exigirRol('refugio'), serializarEscrituras, async (req, res) => {
  try {
    const mascotas = await leerJSON('mascotas');
    const mascota = buscarPorId(mascotas, req.params.id);
    if (!mascota) return res.status(404).json({ error: 'Mascota no encontrada.' });
    if (String(mascota.refugioId) !== String(req.usuario.refugioId)) return res.status(403).json({ error: 'No puedes modificar el expediente de otra mascota.' });
    const datos = req.body || {};
    const tipos = ['Vacunación','Desparasitación','Consulta veterinaria','Tratamiento','Otro'];
    const tipo = String(datos.tipo || '').trim();
    const fecha = String(datos.fecha || '').trim();
    const proximaFecha = String(datos.proximaFecha || '').trim();
    const detalle = String(datos.detalle || '').trim();
    const observaciones = String(datos.observaciones || '').trim();
    const esFecha = v => { if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false; const d = new Date(`${v}T00:00:00.000Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0,10) === v; };
    if (!tipos.includes(tipo)) return res.status(400).json({ error: 'Selecciona un tipo de registro médico válido.' });
    if (!esFecha(fecha)) return res.status(400).json({ error: 'Indica una fecha válida.' });
    if (proximaFecha && !esFecha(proximaFecha)) return res.status(400).json({ error: 'La próxima fecha no es válida.' });
    if (proximaFecha && proximaFecha < fecha) return res.status(400).json({ error: 'La próxima fecha no puede ser anterior al registro.' });
    if (detalle.length < 2 || detalle.length > 160 || observaciones.length > 700) return res.status(400).json({ error: 'El detalle debe tener 2 a 160 caracteres y las observaciones máximo 700.' });
    const historial = Array.isArray(mascota.historialMedico) ? mascota.historialMedico : [];
    if (historial.length >= 100) return res.status(409).json({ error: 'El expediente alcanzó el máximo de 100 registros.' });
    const registro = { id: generarId(), tipo, fecha, proximaFecha, detalle, observaciones, creadoEn: new Date().toISOString(), creadoPor: String(req.usuario.id) };
    mascota.historialMedico = [...historial, registro].sort((a,b) => String(b.fecha).localeCompare(String(a.fecha)));
    mascota.fechaActualizacionMedica = new Date().toISOString();
    await guardarJSON('mascotas', mascotas);
    res.status(201).json({ mensaje: 'Registro agregado al expediente médico.', registro, historialMedico: mascota.historialMedico });
  } catch (error) { enviarError(res, error); }
});

// Validar una importación CSV antes de guardar cualquier mascota.
app.post('/api/auth/refugio/mascotas/importar/validar', exigirRol('refugio'), async (req, res) => {
  try {
    const refugio = buscarPorId(await leerJSON('refugios'), req.usuario.refugioId);
    if (!refugio) return res.status(404).json({ error: 'No se encontró el refugio vinculado a tu cuenta.' });
    const filas = parsearCSVPatitas(req.body?.csv);
    const validaciones = filas.map(f => validarFilaCSVPatitas(f, refugio));
    const errores = validaciones.filter(v => v.errores.length).map(v => ({ fila: v.fila, errores: v.errores }));
    res.json({ total: filas.length, validas: validaciones.length - errores.length, invalidas: errores.length, errores: errores.slice(0, 40), puedeImportar: errores.length === 0 });
  } catch (error) { enviarError(res, error, error.statusCode || 500); }
});

// Guardar en una sola escritura las filas ya validadas; nunca asigna fotografías desde CSV.
app.post('/api/auth/refugio/mascotas/importar', exigirRol('refugio'), serializarEscrituras, async (req, res) => {
  try {
    if (req.body?.confirmacion !== 'IMPORTAR') return res.status(400).json({ error: 'Falta confirmar la importación.' });
    const refugio = buscarPorId(await leerJSON('refugios'), req.usuario.refugioId);
    if (!refugio) return res.status(404).json({ error: 'No se encontró el refugio vinculado a tu cuenta.' });
    const filas = parsearCSVPatitas(req.body?.csv);
    const validaciones = filas.map(f => validarFilaCSVPatitas(f, refugio));
    const errores = validaciones.filter(v => v.errores.length);
    if (errores.length) return res.status(400).json({ error: 'No se guardó ninguna mascota porque el archivo contiene errores.', errores: errores.slice(0,40).map(v => ({ fila:v.fila, errores:v.errores })) });
    const mascotas = await leerJSON('mascotas');
    const nuevas = validaciones.map(v => v.mascota);
    mascotas.push(...nuevas);
    await guardarJSON('mascotas', mascotas);
    res.status(201).json({ mensaje: `Se importaron ${nuevas.length} mascotas. Puedes agregar sus fotografías desde el panel.`, importadas: nuevas.length });
  } catch (error) { enviarError(res, error, error.statusCode || 500); }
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



    res.json(mascotasDelRefugio.map(mascotaParaClientePublica));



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
app.get('/refugios.html', (req, res) => res.sendFile(path.join(__dirname, 'refugio.html')));
app.get('/plantilla-mascotas.csv', exigirRol('refugio'), (req, res) => res.sendFile(path.join(__dirname, 'plantilla-mascotas.csv')));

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

// Manejo centralizado de errores (por ejemplo, archivos demasiado grandes).
// Evita que Express devuelva trazas internas o detalles del servidor al navegador.
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  console.error('Error no controlado en Patitas:', error?.stack || error);

  if (error?.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'La fotografía supera el límite permitido de 5 MB.' });
  }
  if (error instanceof multer.MulterError) {
    return res.status(400).json({ error: 'No se pudo procesar el archivo enviado.' });
  }
  return res.status(500).json({ error: 'Ocurrió un error interno. Inténtalo nuevamente más tarde.' });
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