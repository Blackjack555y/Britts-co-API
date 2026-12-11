// middleware/auth.js
require('dotenv').config();
const jwt = require('jsonwebtoken');

// Sin secreto no hay forma segura de firmar tokens: mejor no arrancar.
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error('JWT_SECRET no está definido (o tiene menos de 32 caracteres). Configúralo en .env / Render.');
}
const JWT_EXPIRES = '24h';

/**
 * Genera un JWT token para un usuario autenticado
 * @param {object} user - { codigo, nombre }
 * @returns {string} JWT token
 */
function generateToken(user) {
  return jwt.sign(
    { codigo: user.codigo, nombre: user.nombre },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES }
  );
}

/**
 * Middleware para verificar JWT token en headers
 * Uso: router.post('/ruta', verifyToken, (req, res) => {...})
 */
function verifyToken(req, res, next) {
  const authHeader = req.headers.authorization;
  
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    console.log('❌ [Auth] Token no proporcionado');
    return res.status(401).json({ success: false, error: 'No autorizado - Token requerido' });
  }

  const token = authHeader.split(' ')[1];

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded; // { codigo, nombre, iat, exp }
    console.log('✅ [Auth] Usuario autenticado:', decoded.codigo, decoded.nombre);
    next();
  } catch (err) {
    console.error('❌ [Auth] Token inválido:', err.message);
    return res.status(401).json({ success: false, error: 'No autorizado - Token inválido o expirado' });
  }
}

/**
 * Middleware para verificar que el usuario es administrador (codigo ZZ2006)
 */
function verifyAdmin(req, res, next) {
  if (!req.user || req.user.codigo !== 'ZZ2006') {
    console.log('❌ [Auth] Acceso denegado - No es admin:', req.user?.codigo);
    return res.status(403).json({ success: false, error: 'Acceso denegado - Solo administradores' });
  }
  next();
}

// Atajo: token válido + admin
const requireAdmin = [verifyToken, verifyAdmin];

module.exports = { generateToken, verifyToken, verifyAdmin, requireAdmin };
