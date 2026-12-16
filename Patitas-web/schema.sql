-- Esquema inicial de Patitas para PostgreSQL (Neon).
-- Se conserva el objeto original completo en la columna datos (JSONB),
-- además de columnas consultables para filtros y relaciones.
-- No se agregan claves foráneas en esta primera migración para conservar
-- registros históricos que hoy apuntan a mascotas que ya no están en mascotas.json.

CREATE TABLE IF NOT EXISTS refugios (
  id TEXT PRIMARY KEY,
  nombre TEXT,
  ubicacion TEXT,
  telefono TEXT,
  correo TEXT,
  latitud DOUBLE PRECISION,
  longitud DOUBLE PRECISION,
  datos JSONB NOT NULL,
  creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mascotas (
  id TEXT PRIMARY KEY,
  refugio_id TEXT,
  nombre TEXT,
  especie TEXT,
  estado TEXT,
  fotografia TEXT,
  datos JSONB NOT NULL,
  creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS usuarios (
  id TEXT PRIMARY KEY,
  rol TEXT,
  nombre TEXT,
  email TEXT,
  refugio_id TEXT,
  sal TEXT,
  password_hash TEXT,
  favoritos JSONB NOT NULL DEFAULT '[]'::jsonb,
  datos JSONB NOT NULL,
  creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS solicitudes (
  id TEXT PRIMARY KEY,
  mascota_id TEXT,
  refugio_id TEXT,
  adoptante_id TEXT,
  estado TEXT,
  fecha TEXT,
  datos JSONB NOT NULL,
  creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mascotas_refugio_id ON mascotas (refugio_id);
CREATE INDEX IF NOT EXISTS idx_mascotas_estado ON mascotas (estado);
CREATE INDEX IF NOT EXISTS idx_solicitudes_mascota_id ON solicitudes (mascota_id);
CREATE INDEX IF NOT EXISTS idx_solicitudes_refugio_id ON solicitudes (refugio_id);
CREATE INDEX IF NOT EXISTS idx_solicitudes_adoptante_id ON solicitudes (adoptante_id);
CREATE INDEX IF NOT EXISTS idx_solicitudes_estado ON solicitudes (estado);
CREATE INDEX IF NOT EXISTS idx_usuarios_email ON usuarios (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_usuarios_refugio_id ON usuarios (refugio_id);


-- Sesiones persistentes: se almacena únicamente el hash del token de cookie.
CREATE TABLE IF NOT EXISTS patitas_sesiones (
  token_hash CHAR(64) PRIMARY KEY,
  usuario_id TEXT NOT NULL,
  expira TIMESTAMPTZ NOT NULL,
  creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_patitas_sesiones_usuario ON patitas_sesiones (usuario_id);
CREATE INDEX IF NOT EXISTS idx_patitas_sesiones_expira ON patitas_sesiones (expira);
