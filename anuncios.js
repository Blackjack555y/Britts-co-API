const express = require('express');
const router = express.Router();
const db = require('./db');
const fs = require('fs');
const { requireAdmin } = require('./middleware/auth');
const { unifiedUpload } = require('./config/multer');
const almacenamiento = require('./lib/almacenamiento');

// Allowed types for the banner style (keeping backward compatibility)
const TIPOS = new Set(['info', 'success', 'warning', 'danger', 'banner', 'popup', 'carousel', 'imagepopup']);
const TIPOS_TXT = "'info'|'success'|'warning'|'danger'|'banner'|'popup'|'carousel'|'imagepopup'";

// Unified upload handler for all file types (primary + carousel slides).
// Multer deja los archivos en ./uploads; almacenamiento.publicar() decide si se quedan
// ahí (local) o se mandan a cPanel (producción).
const uploadFields = unifiedUpload.fields([
  { name: 'image', maxCount: 1 },
  { name: 'carousel_images', maxCount: 10 }
]);

// ==================== HELPERS ====================

function toBool(v) {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return v.toLowerCase() === 'true' || v === '1';
  return undefined;
}

/** db.query en forma de promesa */
function q(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.query(sql, params, (err, result) => (err ? reject(err) : resolve(result)));
  });
}

function rowToApi(r) {
  const obj = {
    id: r.id,
    tipo: r.tipo,
    titulo: r.titulo || undefined,
    mensaje: r.mensaje || null,
    imagen_url: r.imagen_url || r.image_url || null,
    link_url: r.link_url || undefined,
    activo: !!r.activo,
    dismissible: !!r.dismissible,
    include_pages: r.include_pages || null,
    exclude_pages: r.exclude_pages || null,
    starts_at: r.starts_at || null,
    ends_at: r.ends_at || null,
    created_at: r.created_at,
    updated_at: r.updated_at
  };

  // Add carousel_images if tipo is carousel
  if (r.tipo === 'carousel' && r.carousel_images) {
    obj.carousel_images = parseLista(r.carousel_images);
  }

  return obj;
}

/** carousel_images se guarda como JSON en texto */
function parseLista(json) {
  if (!json) return [];
  try {
    const arr = JSON.parse(json);
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    console.error('⚠️ [Anuncios] Error parsing carousel_images:', e.message);
    return [];
  }
}

/**
 * Deactivate all other banners/popups to enforce single-active rule
 */
async function deactivateOthers(excludeId = null) {
  const result = excludeId
    ? await q('UPDATE DBW00003 SET activo = 0 WHERE id != ?', [excludeId])
    : await q('UPDATE DBW00003 SET activo = 0');
  console.log(`✅ [Anuncios] Desactivados ${result.affectedRows} anuncios previos`);
}

/** Borra varias imágenes (locales o en cPanel) sin esperar ni fallar */
function borrarImagenes(urls) {
  (urls || []).filter(Boolean).forEach(u => { almacenamiento.borrar(u); });
}

/**
 * Borra los archivos temporales que multer acaba de dejar en disco
 * (se usa cuando la validación falla, antes de publicarlos)
 */
function limpiarSubidos(req) {
  const archivos = [...(req.files?.image || []), ...(req.files?.carousel_images || [])];
  archivos.forEach(f => fs.unlink(f.path, () => {}));
}

/**
 * Publica (local o cPanel) la imagen principal y los slides que vinieron en el request.
 * Si algo falla a mitad de camino, borra lo que ya se había publicado.
 * @returns {{ imagen_url: string|null, slides: string[]|null }}
 */
async function publicarSubidos(req) {
  const primary = req.files?.image?.[0];
  const slidesFiles = req.files?.carousel_images || [];
  const publicadas = [];
  try {
    let imagen_url = null;
    if (primary) {
      imagen_url = await almacenamiento.publicar(primary, 'anuncios');
      publicadas.push(imagen_url);
    }
    let slides = null;
    if (slidesFiles.length) {
      slides = [];
      for (const f of slidesFiles) {
        const url = await almacenamiento.publicar(f, 'carousels');
        publicadas.push(url);
        slides.push(url);
      }
    }
    return { imagen_url, slides };
  } catch (err) {
    borrarImagenes(publicadas);
    limpiarSubidos(req); // lo que quedó sin publicar
    throw err;
  }
}

function errorPublicacion(res, err) {
  console.error('❌ [Anuncios] Error al guardar imágenes:', err.message);
  return res.status(502).json({ success: false, error: 'No se pudieron guardar las imágenes. Intente de nuevo.' });
}

// ==================== PUBLIC ENDPOINTS ====================

/**
 * GET /api/anuncios/activo
 * Fetch the single active banner/popup (public endpoint for frontend)
 */
router.get('/activo', (req, res) => {
  console.log('📡 [Anuncios] GET /activo - Consultando anuncio activo...');

  const sql = `
    SELECT id, activo, tipo, titulo, mensaje, link_url, imagen_url, carousel_images, dismissible,
           starts_at, ends_at, include_pages, exclude_pages, updated_at
    FROM DBW00003
    WHERE activo = 1
      AND (starts_at IS NULL OR starts_at <= NOW())
      AND (ends_at IS NULL OR ends_at >= NOW())
    ORDER BY updated_at DESC
    LIMIT 1
  `;

  db.query(sql, [], (err, rows) => {
    if (err) {
      console.error('❌ [Anuncios] Error al consultar anuncio activo:', err);
      return res.status(500).json({ error: 'Error al acceder a la base de datos' });
    }

    if (!rows || rows.length === 0) {
      console.log('📭 [Anuncios] No hay anuncio activo');
      return res.status(204).end();
    }

    const anuncio = rows[0];

    // Si la imagen es local y ya no existe en disco, no mostrar un banner roto
    if (anuncio.imagen_url && !almacenamiento.existe(anuncio.imagen_url)) {
      console.log('⚠️ [Anuncios] Imagen no existe, tratando como sin anuncio:', anuncio.imagen_url);
      return res.status(204).end();
    }

    console.log('✅ [Anuncios] Anuncio activo encontrado:', anuncio.id, anuncio.tipo);
    res.json(rowToApi(anuncio));
  });
});

// ==================== ADMIN ENDPOINTS (Protected) ====================

/**
 * GET /api/anuncios
 * List all anuncios (admin only)
 */
router.get('/', requireAdmin, (req, res) => {
  console.log('📡 [Anuncios] GET / - Listando anuncios... Usuario:', req.user.codigo);

  const sql = `
    SELECT id, activo, tipo, titulo, mensaje, link_url, imagen_url, carousel_images, dismissible,
           starts_at, ends_at, include_pages, exclude_pages, created_at, updated_at
    FROM DBW00003
    ORDER BY updated_at DESC
    LIMIT 50
  `;

  db.query(sql, [], (err, rows) => {
    if (err) {
      console.error('❌ [Anuncios] Error al listar:', err);
      return res.status(500).json({ success: false, error: 'Error al acceder a la base de datos' });
    }

    console.log('✅ [Anuncios] Listados:', rows.length, 'registros');
    res.json({ success: true, data: rows.map(rowToApi) });
  });
});

/**
 * POST /api/anuncios
 * Create new banner/popup/carousel with image upload (admin only)
 * For carousel: requires tipo='carousel', image (primary), and carousel_images (2+ images)
 */
router.post('/', requireAdmin, uploadFields, async (req, res) => {
  const tipo = (req.body?.tipo || 'banner').toLowerCase();
  console.log('📤 [Anuncios] POST / - Creando anuncio... Usuario:', req.user.codigo, 'Tipo:', tipo);

  const {
    titulo = null,
    mensaje = null,
    link_url = null,
    include_pages = null,
    exclude_pages = null,
    starts_at = null,
    ends_at = null
  } = req.body;

  // ---- Validaciones (antes de publicar nada) ----
  const rechazar = (msg) => {
    limpiarSubidos(req);
    return res.status(400).json({ success: false, error: msg });
  };

  if (!TIPOS.has(tipo)) return rechazar(`tipo requerido. Valores: ${TIPOS_TXT}`);
  if (tipo === 'popup' && !mensaje) return rechazar('El pop-up requiere mensaje');
  if (!req.files?.image?.[0]) return rechazar('Se requiere imagen principal (campo "image")');
  if (tipo === 'carousel' && (req.files?.carousel_images || []).length < 2) {
    return rechazar("Para carrusel se requieren al menos 2 imágenes adicionales (campo 'carousel_images')");
  }

  // ---- Publicar imágenes (local o cPanel) ----
  let publicadas;
  try {
    publicadas = await publicarSubidos(req);
  } catch (err) {
    return errorPublicacion(res, err);
  }
  const imagen_url = publicadas.imagen_url;
  // Slides solo aplican a carrusel; si llegaron para otro tipo, se descartan
  let carousel_images = null;
  if (tipo === 'carousel') {
    carousel_images = JSON.stringify(publicadas.slides);
    console.log('🎠 [Anuncios] Carrusel con', publicadas.slides.length, 'imágenes');
  } else {
    borrarImagenes(publicadas.slides);
  }

  const activoBool = toBool(req.body?.activo) ?? true;
  const dismissibleBool = toBool(req.body?.dismissible) ?? true;

  try {
    // Single-active enforcement
    if (activoBool) await deactivateOthers();

    const result = await q(`
      INSERT INTO DBW00003
        (tipo, titulo, mensaje, link_url, imagen_url, carousel_images, activo, dismissible,
         include_pages, exclude_pages, starts_at, ends_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())
    `, [
      tipo, titulo, mensaje, link_url, imagen_url, carousel_images,
      activoBool ? 1 : 0, dismissibleBool ? 1 : 0,
      include_pages, exclude_pages, starts_at, ends_at
    ]);

    const rows = await q('SELECT * FROM DBW00003 WHERE id = ?', [result.insertId]);
    console.log('✅ [Anuncios] Creado:', result.insertId, tipo);
    res.status(201).json({
      success: true,
      mensaje: 'Anuncio creado exitosamente',
      data: rowToApi(rows[0])
    });
  } catch (err) {
    console.error('❌ [Anuncios] Error al crear:', err);
    borrarImagenes([imagen_url, ...(tipo === 'carousel' ? publicadas.slides : [])]);
    res.status(500).json({ success: false, error: 'Error al guardar en la base de datos' });
  }
});

/**
 * PUT /api/anuncios/:id
 * Update existing banner/popup/carousel with optional image replacement (admin only).
 * Las imágenes viejas solo se borran cuando el UPDATE salió bien.
 */
router.put('/:id', requireAdmin, uploadFields, async (req, res) => {
  const { id } = req.params;

  let existing;
  try {
    const rows = await q('SELECT * FROM DBW00003 WHERE id = ?', [id]);
    existing = rows[0];
  } catch (err) {
    console.error('❌ [Anuncios] Error al buscar anuncio:', err);
    limpiarSubidos(req);
    return res.status(500).json({ success: false, error: 'Error al acceder a la base de datos' });
  }
  if (!existing) {
    limpiarSubidos(req);
    return res.status(404).json({ success: false, error: 'Anuncio no encontrado' });
  }

  const tipo = (req.body?.tipo || existing.tipo || '').toLowerCase();
  console.log('📝 [Anuncios] PUT /:id - Actualizando anuncio:', id, 'Usuario:', req.user.codigo, 'Tipo:', tipo);

  // Campos: lo que venga en el body, o lo que ya había
  const campo = (k) => (req.body?.[k] !== undefined ? req.body[k] : existing[k]);
  const titulo = campo('titulo');
  const mensaje = campo('mensaje');
  const link_url = campo('link_url');
  const include_pages = campo('include_pages');
  const exclude_pages = campo('exclude_pages');
  const starts_at = campo('starts_at');
  const ends_at = campo('ends_at');
  const activoBool = toBool(campo('activo')) ?? false;
  const dismissibleBool = toBool(campo('dismissible')) ?? true;

  const nuevosSlides = req.files?.carousel_images || [];
  const slidesViejos = parseLista(existing.carousel_images);

  // ---- Validaciones (antes de publicar nada) ----
  const rechazar = (msg) => {
    limpiarSubidos(req);
    return res.status(400).json({ success: false, error: msg });
  };

  if (!TIPOS.has(tipo)) return rechazar(`tipo inválido. Valores: ${TIPOS_TXT}`);
  if (tipo === 'popup' && (!mensaje || `${mensaje}`.trim() === '')) return rechazar('El pop-up requiere mensaje');
  if (tipo === 'carousel') {
    const total = nuevosSlides.length > 0 ? nuevosSlides.length : slidesViejos.length;
    if (total < 2) return rechazar('El carrusel requiere al menos 2 imágenes');
  }

  // ---- Publicar imágenes nuevas ----
  let publicadas;
  try {
    publicadas = await publicarSubidos(req);
  } catch (err) {
    return errorPublicacion(res, err);
  }

  const aBorrarSiSaleBien = [];   // imágenes viejas reemplazadas
  const aBorrarSiFalla = [];      // imágenes nuevas recién publicadas

  let imagen_url = existing.imagen_url;
  if (publicadas.imagen_url) {
    imagen_url = publicadas.imagen_url;
    aBorrarSiFalla.push(publicadas.imagen_url);
    if (existing.imagen_url) aBorrarSiSaleBien.push(existing.imagen_url);
  }

  let carousel_images = existing.carousel_images;
  if (tipo === 'carousel') {
    if (publicadas.slides) {
      carousel_images = JSON.stringify(publicadas.slides);
      aBorrarSiFalla.push(...publicadas.slides);
      aBorrarSiSaleBien.push(...slidesViejos);
      console.log('🎠 [Anuncios] Carrusel actualizado con', publicadas.slides.length, 'imágenes');
    }
  } else {
    // Ya no es carrusel: los slides viejos sobran, y los nuevos (si llegaron) no se usan
    carousel_images = null;
    aBorrarSiSaleBien.push(...slidesViejos);
    borrarImagenes(publicadas.slides);
  }

  try {
    if (activoBool) await deactivateOthers(id);

    await q(`
      UPDATE DBW00003
      SET tipo = ?, titulo = ?, mensaje = ?, link_url = ?, imagen_url = ?, carousel_images = ?,
          activo = ?, dismissible = ?, include_pages = ?, exclude_pages = ?,
          starts_at = ?, ends_at = ?, updated_at = NOW()
      WHERE id = ?
    `, [
      tipo, titulo, mensaje, link_url, imagen_url, carousel_images,
      activoBool ? 1 : 0, dismissibleBool ? 1 : 0,
      include_pages, exclude_pages, starts_at, ends_at, id
    ]);
  } catch (err) {
    console.error('❌ [Anuncios] Error al actualizar:', err);
    borrarImagenes(aBorrarSiFalla); // las viejas siguen intactas
    return res.status(500).json({ success: false, error: 'Error al guardar en la base de datos' });
  }

  // Ahora sí: borrar lo que fue reemplazado
  borrarImagenes(aBorrarSiSaleBien);

  try {
    const rows = await q('SELECT * FROM DBW00003 WHERE id = ?', [id]);
    console.log('✅ [Anuncios] Actualizado:', id, tipo);
    res.json({ success: true, mensaje: 'Anuncio actualizado exitosamente', data: rowToApi(rows[0]) });
  } catch (err) {
    console.error('❌ [Anuncios] Error al leer anuncio actualizado:', err);
    res.status(500).json({ success: false, error: 'Error al acceder a la base de datos' });
  }
});

// PATCH /api/anuncios/:id → actualización parcial (sin archivos)
router.patch('/:id', requireAdmin, express.json(), async (req, res) => {
  const { id } = req.params;
  console.log('📝 [Anuncios] PATCH /:id - Actualización parcial:', id, 'Usuario:', req.user.codigo);

  const body = req.body || {};
  const fields = [];
  const params = [];

  if (body.titulo !== undefined) { fields.push('titulo = ?'); params.push(body.titulo); }
  if (body.mensaje !== undefined) { fields.push('mensaje = ?'); params.push(body.mensaje); }
  if (body.tipo !== undefined) {
    const t = String(body.tipo).toLowerCase();
    if (!TIPOS.has(t)) {
      return res.status(400).json({ success: false, error: 'tipo inválido' });
    }
    fields.push('tipo = ?'); params.push(t);
  }
  if (body.link_url !== undefined) { fields.push('link_url = ?'); params.push(body.link_url); }
  if (body.imagen_url !== undefined) { fields.push('imagen_url = ?'); params.push(body.imagen_url || null); }
  if (body.activo !== undefined) { fields.push('activo = ?'); params.push(toBool(body.activo) ? 1 : 0); }
  if (body.dismissible !== undefined) { fields.push('dismissible = ?'); params.push(toBool(body.dismissible) ? 1 : 0); }
  if (body.starts_at !== undefined) { fields.push('starts_at = ?'); params.push(body.starts_at || null); }
  if (body.ends_at !== undefined) { fields.push('ends_at = ?'); params.push(body.ends_at || null); }
  if (body.include_pages !== undefined) { fields.push('include_pages = ?'); params.push(body.include_pages || null); }
  if (body.exclude_pages !== undefined) { fields.push('exclude_pages = ?'); params.push(body.exclude_pages || null); }

  if (fields.length === 0) {
    return res.status(400).json({ success: false, error: 'No hay cambios para aplicar' });
  }

  try {
    // Si se está activando, desactivar los demás (regla de un solo anuncio activo)
    if (body.activo !== undefined && toBool(body.activo)) await deactivateOthers(id);

    params.push(id);
    const result = await q(`UPDATE DBW00003 SET ${fields.join(', ')}, updated_at = NOW() WHERE id = ?`, params);
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, error: 'Anuncio no encontrado' });
    }

    const rows = await q('SELECT * FROM DBW00003 WHERE id = ?', [id]);
    console.log('✅ [Anuncios] Actualizado (parcial):', id);
    res.json({ success: true, mensaje: 'Anuncio actualizado', data: rowToApi(rows[0]) });
  } catch (err) {
    console.error('❌ [Anuncios] Error al actualizar:', err);
    res.status(500).json({ success: false, error: 'Error al guardar en la base de datos' });
  }
});

/**
 * DELETE /api/anuncios/:id
 * Delete banner/popup/carousel and its image file(s) (admin only)
 */
router.delete('/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  console.log('🗑️ [Anuncios] DELETE /:id - Eliminando anuncio:', id, 'Usuario:', req.user.codigo);

  try {
    const rows = await q('SELECT imagen_url, carousel_images FROM DBW00003 WHERE id = ?', [id]);
    if (!rows.length) {
      return res.status(404).json({ success: false, error: 'Anuncio no encontrado' });
    }
    const record = rows[0];

    await q('DELETE FROM DBW00003 WHERE id = ?', [id]);

    // Borrar imagen principal y slides (estén en disco local o en cPanel)
    borrarImagenes([record.imagen_url, ...parseLista(record.carousel_images)]);

    console.log('✅ [Anuncios] Eliminado:', id);
    res.json({ success: true, mensaje: 'Anuncio eliminado exitosamente' });
  } catch (err) {
    console.error('❌ [Anuncios] Error al eliminar:', err);
    res.status(500).json({ success: false, error: 'Error al eliminar de la base de datos' });
  }
});

module.exports = router;
