require('dotenv').config();
const express = require('express');
const nodemailer = require('nodemailer');
const multer = require('multer');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');

// Falla al arrancar si falta JWT_SECRET (ver middleware/auth.js)
const { generateToken, requireAdmin } = require('./middleware/auth');
const { crearUploadAdjuntos } = require('./config/multer');
const { escapeHtml, textoAHtml, limpiarAsunto } = require('./lib/html');

const app = express();

// --- CORS CONFIGURADO CORRECTAMENTE ---
app.use(cors({
  origin: [
    'https://brittsco.com',
    'https://www.brittsco.com',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:5500', // VS Code Live Server
    'http://127.0.0.1:5500'
  ],
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  exposedHeaders: ['Content-Length', 'X-Request-Id'],
  credentials: true,
  preflightContinue: false,
  optionsSuccessStatus: 204
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Adjuntos del formulario por correo: se guardan en una carpeta temporal
// del sistema (no pública) y se borran después de enviar el correo.
const uploadCorreo = crearUploadAdjuntos(path.join(os.tmpdir(), 'britts-formulario'));
// Formularios sin archivos: rechaza cualquier archivo que llegue
const sinArchivos = multer().none();

// Un solo transporter para toda la app
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: 587,
  secure: false, // usar STARTTLS
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS
  }
});

// Función para generar código
function generarCodigoRequerimiento() {
  const prefijo = "BRT";
  const fecha = new Date();
  const dia = String(fecha.getDate()).padStart(2, '0');
  const mes = String(fecha.getMonth() + 1).padStart(2, '0');
  const anio = String(fecha.getFullYear()).slice(-2);

  const fechaStr = `${anio}${mes}${dia}`;

  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let codigo = "";
  for (let i = 0; i < 3; i++) {
    codigo += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return `${prefijo}${fechaStr}${codigo}`;
}

// Ruta para procesar el formulario
app.post('/api/formulario', uploadCorreo.single('archivo'), async (req, res) => {
  const {
    email,
    asunto,
    tipo,
    solucion,
    programa,
    version,
    detalle,
    contacto,
  } = req.body;

  const file = req.file;
  const codigoReq = generarCodigoRequerimiento();

  // Contenido del mensaje (todo lo que viene del usuario va escapado)
  const mailOptions = {
    from: `"Formulario Web" <${process.env.SMTP_FROM}>`,
    to: process.env.SMTP_TO,
    replyTo: email || undefined,
    subject: `Nuevo requerimiento: ${limpiarAsunto(asunto)} (Código: ${codigoReq})`,
    html: `
      <h2>Nuevo requerimiento recibido</h2>
      <p><strong>Código:</strong> ${codigoReq}</p>
      <p><strong>Correo:</strong> ${escapeHtml(email)}</p>
      <p><strong>Asunto:</strong> ${escapeHtml(asunto)}</p>
      <p><strong>Tipo:</strong> ${escapeHtml(tipo)}</p>
      <p><strong>Solución:</strong> ${escapeHtml(solucion)}</p>
      <p><strong>Programa:</strong> ${escapeHtml(programa)}</p>
      <p><strong>Versión:</strong> ${escapeHtml(version)}</p>
      <p><strong>Detalle:</strong><br>${textoAHtml(detalle)}</p>
      <p><strong>Contacto:</strong> ${escapeHtml(contacto)}</p>
    `,
    attachments: file
      ? [
          {
            filename: path.basename(file.originalname),
            path: file.path
          }
        ]
      : []
  };

  try {
    await transporter.sendMail(mailOptions);
    res.status(200).json({ message: 'Correo enviado correctamente.', codigo: codigoReq });
  } catch (err) {
    console.error('Error al enviar correo:', err);
    res.status(500).json({ message: 'Error al enviar el correo.' });
  } finally {
    // El adjunto ya viajó en el correo: no lo guardamos
    if (file) fs.unlink(file.path, () => {});
  }
});

// === ROUTERS Y RUTAS ===
const db = require('./db');

// Requerimientos DB
const requerimientosdb = require('./requerimientosdb');
app.use('/api/requerimientosdb', requerimientosdb);

// Contacto DB (persistencia de mensajes de contacto)
const contactodb = require('./contactodb');
app.use('/api/contactodb', contactodb);

// Descargas
const descargasRoute = require('./descargas');
app.use('/', descargasRoute);

// Anuncios (banner superior)
const anuncios = require('./anuncios');
app.use('/api/anuncios', anuncios);

// Servir SOLO las imágenes de anuncios/carruseles (públicas) con caché duradera.
// Los adjuntos de clientes (uploads/requerimientos, uploads/contacto, uploads/privado) NO se sirven.
const staticOpts = {
  maxAge: '30d',
  etag: true,
  immutable: true,
  setHeaders: (res) => {
    // 30 días en segundos
    res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
  }
};
app.use('/uploads/anuncios', express.static(path.join(__dirname, 'uploads', 'anuncios'), staticOpts));
app.use('/uploads/carousels', express.static(path.join(__dirname, 'uploads', 'carousels'), staticOpts));

// Formulario de contacto (email-only legacy endpoint)

app.post('/api/contacto', sinArchivos, async (req, res) => {
  const { nombre, email, asunto, mensaje } = req.body;


  const codigoContacto = generarCodigoRequerimiento(); // puedes cambiar el prefijo si quieres

  const mailOptions = {
    from: `"Contacto Web" <${process.env.SMTP_FROM}>`,
    to: process.env.SMTP_TO,
    replyTo: email || undefined,
    subject: `Nuevo mensaje de contacto: ${limpiarAsunto(asunto)}`,
    html: `
      <h2>Nuevo mensaje desde el formulario de contacto</h2>
      <p><strong>Nombre:</strong> ${escapeHtml(nombre)}</p>
      <p><strong>Correo:</strong> ${escapeHtml(email)}</p>
      <p><strong>Asunto:</strong> ${escapeHtml(asunto)}</p>
      <p><strong>Mensaje:</strong><br>${textoAHtml(mensaje)}</p>
    `,
  };

  try {
    await transporter.sendMail(mailOptions);
    res.status(200).json({ message: 'Mensaje enviado correctamente.', codigo: codigoContacto });
  } catch (error) {
    console.error('Error al enviar contacto:', error);
    res.status(500).json({ message: 'Error al enviar el mensaje.' });
  }
});

// DBW00001 legacy query endpoint (solo admin)
app.get('/api/dbw00001', requireAdmin, (req, res) => {
  db.query('SELECT * FROM DBW00001', [], (err, results) => {
    if (err) {
      console.error('❌ Error:', err);  // muestra error completo
      return res.status(500).json({ error: 'Error consultando la base de datos' });
    }
    res.json(results);
  });
});

const { verificarLogin } = require('./login');

app.post('/api/login', (req, res) => {
  const { usuario, contrasena } = req.body;

  if (!usuario || !contrasena) {
    return res.status(400).json({ success: false, error: 'Usuario y contraseña son obligatorios' });
  }

  const resultado = verificarLogin(usuario, contrasena);

  if (resultado.success) {
    const token = generateToken({ codigo: resultado.codigo, nombre: resultado.nombre });
    console.log('✅ [Login] Usuario autenticado:', resultado.codigo);
    return res.status(200).json({
      success: true,
      codigo: resultado.codigo,
      nombre: resultado.nombre,
      token: token // JWT token for subsequent requests
    });
  } else {
    console.log('❌ [Login] Credenciales inválidas para:', usuario);
    return res.status(401).json({ success: false, error: resultado.error });
  }
});

// === MANEJO DE ERRORES ===
// Errores de subida (tipo/tamaño de archivo) → 400 en JSON, el resto → 500 en JSON
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const mensajes = {
      LIMIT_FILE_SIZE: 'El archivo supera el tamaño máximo permitido.',
      LIMIT_FILE_COUNT: 'Se enviaron demasiados archivos.',
      LIMIT_UNEXPECTED_FILE: 'Este formulario no acepta archivos en ese campo.'
    };
    return res.status(400).json({ success: false, error: mensajes[err.code] || err.message, message: mensajes[err.code] || err.message });
  }
  if (err && /tipo de archivo/i.test(err.message || '')) {
    return res.status(400).json({ success: false, error: err.message, message: err.message });
  }
  console.error('❌ Error no manejado:', err);
  res.status(500).json({ success: false, error: 'Error interno del servidor', message: 'Error interno del servidor' });
});

// === INICIAR SERVIDOR ===
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Servidor corriendo en el puerto ${PORT}`);
});
