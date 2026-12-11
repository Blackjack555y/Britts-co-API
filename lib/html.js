// lib/html.js
// Helpers para meter texto de usuarios en HTML (correos) sin permitir inyección.

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escapa caracteres especiales de HTML. null/undefined → '' */
function escapeHtml(valor) {
  return String(valor ?? '').replace(/[&<>"']/g, c => ESCAPES[c]);
}

/** Escapa y convierte saltos de línea en <br> (para textos largos como "detalle"). */
function textoAHtml(valor) {
  return escapeHtml(valor).replace(/\r?\n/g, '<br>');
}

/** Asunto de correo en una sola línea y con largo razonable. */
function limpiarAsunto(valor) {
  return String(valor ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
}

module.exports = { escapeHtml, textoAHtml, limpiarAsunto };
