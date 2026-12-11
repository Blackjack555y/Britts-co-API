// lib/almacenamiento.js
// Dónde viven las imágenes de anuncios/carruseles.
//
// - Producción (Render): el disco de Render se borra en cada deploy/reinicio, así que
//   las imágenes se reenvían a cPanel (banner-upload.php), que tiene disco permanente.
//   Se activa definiendo CPANEL_UPLOAD_URL y CPANEL_UPLOAD_KEY.
// - Local (sin esas variables): se quedan en ./uploads como siempre.
//
// En la BD se guarda:
//   remoto → URL completa  (https://brittsco.com/home/uploads/anuncios/anuncio-123-abc.jpg)
//   local  → ruta relativa (/uploads/anuncios/anuncio-123-abc.jpg)
// El frontend ya entiende ambas.

const fs = require('fs');
const path = require('path');

const CARPETAS = new Set(['anuncios', 'carousels']);
const UPLOAD_URL = process.env.CPANEL_UPLOAD_URL || '';
const UPLOAD_KEY = process.env.CPANEL_UPLOAD_KEY || '';
const REMOTO = !!(UPLOAD_URL && UPLOAD_KEY);
const LOCAL_ROOT = path.join(__dirname, '..', 'uploads');

if (UPLOAD_URL && !UPLOAD_KEY) {
  throw new Error('CPANEL_UPLOAD_URL está definido pero falta CPANEL_UPLOAD_KEY.');
}
console.log(REMOTO
  ? `🗄️  Imágenes de anuncios → cPanel (${UPLOAD_URL})`
  : '🗄️  Imágenes de anuncios → disco local (./uploads)');

async function llamarCpanel(formData) {
  const res = await fetch(UPLOAD_URL, {
    method: 'POST',
    headers: { 'X-Upload-Key': UPLOAD_KEY },
    body: formData,
    signal: AbortSignal.timeout(30000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    throw new Error(`cPanel respondió ${res.status}: ${data.error || 'respuesta inválida'}`);
  }
  return data;
}

/**
 * Publica un archivo recién subido por multer y devuelve la URL que se guarda en la BD.
 * En modo remoto lo sube a cPanel y borra la copia temporal local.
 */
async function publicar(file, carpeta) {
  if (!CARPETAS.has(carpeta)) throw new Error(`Carpeta inválida: ${carpeta}`);
  if (!REMOTO) return `/uploads/${carpeta}/${file.filename}`;

  try {
    const buffer = await fs.promises.readFile(file.path);
    const fd = new FormData();
    fd.append('action', 'upload');
    fd.append('carpeta', carpeta);
    fd.append('file', new Blob([buffer], { type: file.mimetype }), file.filename);
    const data = await llamarCpanel(fd);
    console.log('☁️  [Almacenamiento] Subida a cPanel:', data.url);
    return data.url;
  } finally {
    await fs.promises.unlink(file.path).catch(() => {});
  }
}

/** Separa "…/uploads/<carpeta>/<archivo>" de una URL o ruta guardada en la BD. */
function partes(url) {
  const m = /\/uploads\/(anuncios|carousels)\/([A-Za-z0-9._-]+)$/.exec(String(url || '').split('?')[0]);
  return m ? { carpeta: m[1], archivo: m[2] } : null;
}

function esRemota(url) {
  return /^https?:\/\//i.test(String(url || ''));
}

/**
 * Borra una imagen a partir de lo guardado en la BD (local o remota).
 * Nunca lanza error: si falla, solo lo registra.
 */
async function borrar(url) {
  const p = partes(url);
  if (!p) return;
  try {
    if (esRemota(url)) {
      if (!REMOTO) {
        console.warn('⚠️ [Almacenamiento] Imagen remota y cPanel no configurado, no se borra:', url);
        return;
      }
      const fd = new FormData();
      fd.append('action', 'delete');
      fd.append('carpeta', p.carpeta);
      fd.append('archivo', p.archivo);
      await llamarCpanel(fd);
    } else {
      const full = path.join(LOCAL_ROOT, p.carpeta, p.archivo);
      if (fs.existsSync(full)) fs.unlinkSync(full);
    }
    console.log('🗑️ [Almacenamiento] Imagen eliminada:', p.carpeta, p.archivo);
  } catch (err) {
    console.error('❌ [Almacenamiento] Error al eliminar imagen:', url, err.message);
  }
}

/** Para URLs locales verifica que el archivo exista; las remotas se asumen existentes. */
function existe(url) {
  if (!url || esRemota(url)) return true;
  const p = partes(url);
  return !!p && fs.existsSync(path.join(LOCAL_ROOT, p.carpeta, p.archivo));
}

module.exports = { publicar, borrar, existe, REMOTO };
