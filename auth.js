const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);
const router = express.Router();
const storage = path.join(__dirname, 'storage');
fs.mkdirSync(storage, { recursive: true });
const db = new DatabaseSync(path.join(storage, 'auladrop.sqlite'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec([
'CREATE TABLE IF NOT EXISTS teachers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL);',
"CREATE TABLE IF NOT EXISTS groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE, description TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);",
'CREATE TABLE IF NOT EXISTS invite_codes (id INTEGER PRIMARY KEY AUTOINCREMENT, group_id INTEGER NOT NULL REFERENCES groups(id), code_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, expires_at TEXT, revoked_at TEXT, max_uses INTEGER, uses INTEGER NOT NULL DEFAULT 0);',
"CREATE TABLE IF NOT EXISTS students (id INTEGER PRIMARY KEY AUTOINCREMENT, group_id INTEGER NOT NULL REFERENCES groups(id), name TEXT NOT NULL, email TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','suspended')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL);",
'CREATE TABLE IF NOT EXISTS sessions (sid TEXT PRIMARY KEY, expires INTEGER NOT NULL, data TEXT NOT NULL);',
'CREATE INDEX IF NOT EXISTS idx_students_status ON students(status);',
'CREATE INDEX IF NOT EXISTS idx_students_group ON students(group_id);',
'CREATE INDEX IF NOT EXISTS idx_invite_group ON invite_codes(group_id);',
'CREATE TABLE IF NOT EXISTS attendance (id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE, group_id INTEGER NOT NULL REFERENCES groups(id), attendance_date TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN (\'present\',\'late\',\'absent\')), source TEXT NOT NULL DEFAULT \'auto\' CHECK(source IN (\'auto\',\'manual\')), marked_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(student_id,attendance_date));',
'CREATE INDEX IF NOT EXISTS idx_attendance_group_date ON attendance(group_id,attendance_date);'
].join('\n'));

// Ampliación compatible del perfil de alumnos: no altera las cuentas existentes.
const studentColumns = new Set(db.prepare('PRAGMA table_info(students)').all().map(column => column.name));
for (const [column, definition] of [['first_name', "TEXT NOT NULL DEFAULT ''"], ['last_name', "TEXT NOT NULL DEFAULT ''"], ['second_last_name', "TEXT NOT NULL DEFAULT ''"], ['gender', 'TEXT']]) {
  if (!studentColumns.has(column)) db.exec('ALTER TABLE students ADD COLUMN ' + column + ' ' + definition);
}
db.exec("UPDATE students SET first_name=name WHERE first_name='' AND last_name='' AND second_last_name=''");


const legacyActivitiesPath = path.join(storage, 'actividades.json');
if (fs.existsSync(legacyActivitiesPath)) {
  try {
    const legacyActivities = JSON.parse(fs.readFileSync(legacyActivitiesPath, 'utf8'));
    const insertGroup = db.prepare('INSERT OR IGNORE INTO groups (name,description,created_at) VALUES (?, ?, ?)');
    const now = new Date().toISOString();
    for (const activity of legacyActivities) {
      const groupName = typeof activity.grupo === 'string' ? activity.grupo.trim() : '';
      if (groupName) insertGroup.run(groupName, 'Grupo importado de las actividades existentes', now);
    }
  } catch (error) {
    console.error('No se pudieron importar los grupos existentes:', error.message);
  }
}

const secretPath = path.join(storage, '.session-secret');
let sessionSecret;
if (fs.existsSync(secretPath)) {
  sessionSecret = fs.readFileSync(secretPath, 'utf8').trim();
} else {
  sessionSecret = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(secretPath, sessionSecret, { mode: 0o600, flag: 'wx' });
}
db.prepare('DELETE FROM sessions WHERE expires <= ?').run(Date.now());

function signSessionId(sid) {
  return crypto.createHmac('sha256', sessionSecret).update(sid).digest('base64url');
}
function setSessionCookie(res, sid) {
  const value = sid + '.' + signSessionId(sid);
  const parts = ['auladrop.sid=' + encodeURIComponent(value), 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=604800'];
  if (process.env.NODE_ENV === 'production') parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}
function clearSessionCookie(res) {
  const parts = ['auladrop.sid=', 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (process.env.NODE_ENV === 'production') parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}
function attachSessionMethods(req, res, sid, data) {
  const sessionData = data && typeof data === 'object' ? data : {};
  req.sessionID = sid || null;
  req.session = sessionData;
  req.session.regenerate = callback => {
    try {
      if (req.sessionID) db.prepare('DELETE FROM sessions WHERE sid=?').run(req.sessionID);
      req.sessionID = crypto.randomBytes(32).toString('hex');
      for (const key of Object.keys(req.session)) { if (!['regenerate', 'save', 'destroy'].includes(key)) delete req.session[key]; }
      setSessionCookie(res, req.sessionID);
      callback && callback(null);
    } catch (error) { callback && callback(error); }
  };
  req.session.save = callback => {
    try {
      if (!req.sessionID) req.sessionID = crypto.randomBytes(32).toString('hex');
      const expires = Date.now() + 604800000;
      const serializable = {};
      for (const [key, value] of Object.entries(req.session)) {
        if (typeof value !== 'function') serializable[key] = value;
      }
      db.prepare('INSERT OR REPLACE INTO sessions (sid,expires,data) VALUES (?,?,?)')
        .run(req.sessionID, expires, JSON.stringify(serializable));
      setSessionCookie(res, req.sessionID);
      callback && callback(null);
    } catch (error) { callback && callback(error); }
  };
  req.session.destroy = callback => {
    try {
      if (req.sessionID) db.prepare('DELETE FROM sessions WHERE sid=?').run(req.sessionID);
      req.sessionID = null;
      for (const key of Object.keys(req.session)) delete req.session[key];
      clearSessionCookie(res);
      callback && callback(null);
    } catch (error) { callback && callback(error); }
  };
}
const sessionMiddleware = (req, res, next) => {
  try {
    const cookieHeader = req.headers.cookie || '';
    const rawCookie = cookieHeader.split(';').map(v => v.trim()).find(v => v.startsWith('auladrop.sid='));
    let sid = null;
    let data = {};
    if (rawCookie) {
      const token = decodeURIComponent(rawCookie.slice('auladrop.sid='.length));
      const separator = token.lastIndexOf('.');
      if (separator > 0) {
        const candidate = token.slice(0, separator);
        const signature = token.slice(separator + 1);
        const expected = signSessionId(candidate);
        const suppliedBuffer = Buffer.from(signature);
        const expectedBuffer = Buffer.from(expected);
        if (suppliedBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(suppliedBuffer, expectedBuffer)) {
          const row = db.prepare('SELECT data,expires FROM sessions WHERE sid=?').get(candidate);
          if (row && row.expires > Date.now()) {
            sid = candidate;
            data = JSON.parse(row.data);
          } else if (row) {
            db.prepare('DELETE FROM sessions WHERE sid=?').run(candidate);
          }
        }
      }
    }
    attachSessionMethods(req, res, sid, data);
    next();
  } catch (error) { next(error); }
};
function isLocalRequest(req) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
}
function requireTeacher(req, res, next) {
  if (!req.session.user || req.session.user.role !== 'teacher') return res.status(401).json({ error: 'Inicia sesión como profesor para continuar.' });
  next();
}
function requireStudent(req, res, next) {
  if (!req.session.user || req.session.user.role !== 'student') {
    return res.status(401).json({ error: 'Inicia sesión con tu cuenta de alumno.' });
  }
  const current = db.prepare('SELECT s.id,s.name,s.first_name,s.last_name,s.second_last_name,s.gender,s.email,s.status,g.name AS group_name,g.active AS group_active FROM students s JOIN groups g ON g.id=s.group_id WHERE s.id=?').get(req.session.user.id);
  if (!current || current.status !== 'approved' || !current.group_active) {
    return res.status(403).json({ error: 'Tu cuenta no está aprobada o fue suspendida. Contacta al profesor.' });
  }
  req.session.user.name = current.name;
  req.session.user.first_name = current.first_name;
  req.session.user.last_name = current.last_name;
  req.session.user.second_last_name = current.second_last_name;
  req.session.user.gender = current.gender;
  req.session.user.email = current.email;
  req.session.user.status = current.status;
  req.session.user.group = current.group_name;
  next();
}
function cleanEmail(value) { return typeof value === 'string' ? value.trim().toLowerCase() : ''; }
function validEmail(value) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 190; }
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return 'scrypt$' + salt.toString('hex') + '$' + Buffer.from(key).toString('hex');
}
async function verifyPassword(password, encoded) {
  try {
    const parts = encoded.split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    const actual = Buffer.from(await scrypt(password, salt, expected.length));
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch { return false; }
}
function mexicoDate() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function markLoginAttendance(studentId, groupId) {
  const now = new Date().toISOString();
  // El inicio de sesión convierte una ausencia automática en presente.
  // Nunca sobrescribe una corrección manual del profesor.
  db.prepare("INSERT INTO attendance (student_id,group_id,attendance_date,status,source,marked_at,updated_at) VALUES (?,?,?,'present','auto',?,?) ON CONFLICT(student_id,attendance_date) DO UPDATE SET status='present',source='auto',marked_at=excluded.marked_at,updated_at=excluded.updated_at WHERE attendance.source='auto'")
    .run(studentId, groupId, mexicoDate(), now, now);
}
function publicUser(user) {
  return { id: user.id, name: user.name, firstName: user.first_name || null, lastName: user.last_name || null, secondLastName: user.second_last_name || null, gender: user.gender || null, email: user.email, role: user.role, status: user.status, group: user.group || null };
}
function setSession(req, user) {
  return new Promise((resolve, reject) => {
    req.session.regenerate(error => {
      if (error) return reject(error);
      req.session.user = user;
      req.session.save(saveError => saveError ? reject(saveError) : resolve());
    });
  });
}

router.get('/api/auth/status', (req, res) => {
  const teacherExists = !!db.prepare('SELECT id FROM teachers LIMIT 1').get();
  res.json({ teacherConfigured: teacherExists, authenticated: !!req.session.user, user: req.session.user ? publicUser(req.session.user) : null });
});

router.post('/api/auth/setup', async (req, res) => {
  if (!isLocalRequest(req)) return res.status(403).json({ error: 'La configuración inicial solo se permite desde la computadora del servidor.' });
  if (db.prepare('SELECT id FROM teachers LIMIT 1').get()) return res.status(409).json({ error: 'El profesor ya está configurado. Inicia sesión.' });
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  const email = cleanEmail(req.body.email);
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (name.length < 2 || name.length > 100 || !validEmail(email) || password.length < 10 || password.length > 200) {
    return res.status(400).json({ error: 'Revisa los datos. La contraseña debe tener al menos 10 caracteres.' });
  }
  try {
    const passwordHash = await hashPassword(password);
    const info = db.prepare('INSERT INTO teachers (name,email,password_hash,created_at) VALUES (?,?,?,?)').run(name, email, passwordHash, new Date().toISOString());
    const user = { id: Number(info.lastInsertRowid), name, email, role: 'teacher', status: 'approved' };
    await setSession(req, user);
    res.status(201).json({ mensaje: 'Cuenta de profesor creada.', user: publicUser(user) });
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'Ese correo ya está registrado.' });
    console.error(error);
    res.status(500).json({ error: 'No se pudo configurar la cuenta del profesor.' });
  }
});

router.post('/api/auth/login', async (req, res) => {
  const email = cleanEmail(req.body.email);
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (!validEmail(email) || !password || password.length > 200) return res.status(400).json({ error: 'Escribe un correo y contraseña válidos.' });
  try {
    const teacher = db.prepare('SELECT id,name,email,password_hash FROM teachers WHERE email = ?').get(email);
    if (teacher) {
      if (!await verifyPassword(password, teacher.password_hash)) return res.status(401).json({ error: 'La contraseña del profesor es incorrecta.', field: 'password' });
      const user = { id: teacher.id, name: teacher.name, email: teacher.email, role: 'teacher', status: 'approved' };
      await setSession(req, user);
      return res.json({ user: publicUser(user) });
    }
    const student = db.prepare('SELECT s.id,s.group_id,s.name,s.first_name,s.last_name,s.second_last_name,s.gender,s.email,s.password_hash,s.status,g.name AS group_name FROM students s JOIN groups g ON g.id=s.group_id WHERE s.email = ?').get(email);
    if (!student) return res.status(404).json({ error: 'No existe una cuenta registrada con ese correo. Revisa el correo o solicita tu registro al profesor.', field: 'email' });
    if (!await verifyPassword(password, student.password_hash)) return res.status(401).json({ error: 'La contraseña es incorrecta. Verifica que esté escrita correctamente.', field: 'password' });
    if (student) {
      if (student.status !== 'approved') {
        const message = student.status === 'pending' ? 'Tu solicitud está pendiente de aprobación del profesor.' : student.status === 'rejected' ? 'Tu solicitud no fue aprobada. Contacta al profesor.' : 'Tu cuenta está suspendida. Contacta al profesor.';
        return res.status(403).json({ error: message, status: student.status });
      }
      const user = { id: student.id, name: student.name, first_name: student.first_name, last_name: student.last_name, second_last_name: student.second_last_name, gender: student.gender, email: student.email, role: 'student', status: student.status, group: student.group_name };
      await setSession(req, user);
      markLoginAttendance(student.id, student.group_id);
      return res.json({ user: publicUser(user) });
    }
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'No se pudo iniciar sesión.' });
  }
});

router.post('/api/auth/register', async (req, res) => {
  const firstName = typeof req.body.firstName === 'string' ? req.body.firstName.trim() : '';
  const lastName = typeof req.body.lastName === 'string' ? req.body.lastName.trim() : '';
  const secondLastName = typeof req.body.secondLastName === 'string' ? req.body.secondLastName.trim() : '';
  const gender = typeof req.body.gender === 'string' ? req.body.gender : '';
  const name = [firstName, lastName, secondLastName].filter(Boolean).join(' ');
  const email = cleanEmail(req.body.email);
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const code = typeof req.body.inviteCode === 'string' ? req.body.inviteCode.trim().toUpperCase().replace(/\s/g, '') : '';
  if (firstName.length < 2 || firstName.length > 60 || lastName.length < 2 || lastName.length > 60 || secondLastName.length > 60 || name.length > 180) return res.status(400).json({ error: 'Escribe nombre y apellido paterno. El apellido materno es opcional.' });
  if (!['masculino','femenino','otro','prefiero-no-decirlo'].includes(gender)) return res.status(400).json({ error: 'Selecciona una opción de género.' });
  if (!validEmail(email)) return res.status(400).json({ error: 'Escribe un correo electrónico válido.' });
  if (password.length < 10 || password.length > 200) return res.status(400).json({ error: 'La contraseña debe tener entre 10 y 200 caracteres.' });
  // Se aceptan códigos nuevos de 8 caracteres y códigos hexadecimales antiguos de 32 para no invalidar invitaciones ya compartidas.
  if (!/^(?:[A-HJ-NP-Z2-9]{8}|[A-F0-9]{32})$/.test(code)) return res.status(400).json({ error: 'El código debe tener 8 caracteres. Si recibiste uno anterior, pega el código completo de 32 caracteres.' });
  try {
    const codeHash = crypto.createHash('sha256').update(code).digest('hex');
    const invitation = db.prepare('SELECT i.id,i.group_id,i.expires_at,i.revoked_at,i.max_uses,i.uses,g.name AS group_name,g.active FROM invite_codes i JOIN groups g ON g.id=i.group_id WHERE i.code_hash = ?').get(codeHash);
    if (!invitation || invitation.revoked_at || !invitation.active || (invitation.expires_at && Date.parse(invitation.expires_at) <= Date.now()) || (invitation.max_uses !== null && invitation.uses >= invitation.max_uses)) {
      return res.status(400).json({ error: 'El código no es válido, expiró o fue revocado.' });
    }
    if (db.prepare('SELECT id FROM students WHERE email = ?').get(email) || db.prepare('SELECT id FROM teachers WHERE email = ?').get(email)) return res.status(409).json({ error: 'Ya existe una cuenta con ese correo.' });
    const passwordHash = await hashPassword(password);
    const now = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = db.prepare('SELECT uses,max_uses,expires_at,revoked_at FROM invite_codes WHERE id=?').get(invitation.id);
      if (!current || current.revoked_at || (current.expires_at && Date.parse(current.expires_at) <= Date.now()) || (current.max_uses !== null && current.uses >= current.max_uses)) {
        db.exec('ROLLBACK');
        return res.status(400).json({ error: 'El código ya no está disponible.' });
      }
      db.prepare('INSERT INTO students (group_id,name,first_name,last_name,second_last_name,gender,email,password_hash,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(invitation.group_id, name, firstName, lastName, secondLastName, gender, email, passwordHash, 'pending', now, now);
      db.prepare('UPDATE invite_codes SET uses = uses + 1 WHERE id = ?').run(invitation.id);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    res.status(201).json({ mensaje: 'Solicitud enviada. Podrás iniciar sesión cuando el profesor apruebe tu cuenta.' });
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'Ya existe una cuenta con ese correo.' });
    console.error(error);
    res.status(500).json({ error: 'No se pudo enviar la solicitud.' });
  }
});

router.post('/api/auth/logout', (req, res) => {
  req.session.destroy(error => {
    if (error) return res.status(500).json({ error: 'No se pudo cerrar la sesión.' });
    res.clearCookie('auladrop.sid');
    res.json({ mensaje: 'Sesión cerrada.' });
  });
});

router.get('/api/teacher/groups', requireTeacher, (req, res) => {
  const groups = db.prepare('SELECT g.id,g.name,g.description,g.active,g.created_at,(SELECT COUNT(*) FROM students s WHERE s.group_id=g.id) AS students,(SELECT COUNT(*) FROM invite_codes i WHERE i.group_id=g.id AND i.revoked_at IS NULL) AS active_codes FROM groups g ORDER BY g.name COLLATE NOCASE').all();
  res.json(groups);
});
router.post('/api/teacher/groups', requireTeacher, (req, res) => {
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  const description = typeof req.body.description === 'string' ? req.body.description.trim() : '';
  if (name.length < 2 || name.length > 80 || description.length > 250) return res.status(400).json({ error: 'Nombre o descripción no válidos.' });
  try {
    const result = db.prepare('INSERT INTO groups (name,description,created_at) VALUES (?,?,?)').run(name, description, new Date().toISOString());
    res.status(201).json({ id: Number(result.lastInsertRowid), name, description, active: 1 });
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'Ya existe un grupo con ese nombre.' });
    res.status(500).json({ error: 'No se pudo crear el grupo.' });
  }
});
router.patch('/api/teacher/groups/:id', requireTeacher, (req, res) => {
  const id = Number(req.params.id);
  const group = db.prepare('SELECT * FROM groups WHERE id=?').get(id);
  if (!group) return res.status(404).json({ error: 'Grupo no encontrado.' });
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : group.name;
  const description = typeof req.body.description === 'string' ? req.body.description.trim() : group.description;
  const active = typeof req.body.active === 'boolean' ? (req.body.active ? 1 : 0) : group.active;
  if (name.length < 2 || name.length > 80 || description.length > 250) return res.status(400).json({ error: 'Datos del grupo no válidos.' });
  try {
    db.prepare('UPDATE groups SET name=?,description=?,active=? WHERE id=?').run(name, description, active, id);
    res.json({ mensaje: 'Grupo actualizado.' });
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'Ya existe un grupo con ese nombre.' });
    res.status(500).json({ error: 'No se pudo actualizar el grupo.' });
  }
});
router.post('/api/teacher/groups/:id/invitations', requireTeacher, (req, res) => {
  const groupId = Number(req.params.id);
  const group = db.prepare('SELECT id,active FROM groups WHERE id=?').get(groupId);
  if (!group || !group.active) return res.status(404).json({ error: 'Grupo no encontrado o inactivo.' });
  const maxUses = req.body.maxUses === null || req.body.maxUses === undefined || req.body.maxUses === '' ? null : Number(req.body.maxUses);
  const expiresDays = req.body.expiresDays === null || req.body.expiresDays === undefined || req.body.expiresDays === '' ? null : Number(req.body.expiresDays);
  if ((maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 500)) || (expiresDays !== null && (!Number.isInteger(expiresDays) || expiresDays < 1 || expiresDays > 365))) return res.status(400).json({ error: 'Límite de usos o vigencia no válidos.' });
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const code = Array.from(crypto.randomBytes(8), byte => alphabet[byte & 31]).join('');
  const codeHash = crypto.createHash('sha256').update(code).digest('hex');
  const expiresAt = expiresDays === null ? null : new Date(Date.now() + expiresDays * 86400000).toISOString();
  const result = db.prepare('INSERT INTO invite_codes (group_id,code_hash,created_at,expires_at,max_uses) VALUES (?,?,?,?,?)').run(groupId, codeHash, new Date().toISOString(), expiresAt, maxUses);
  res.status(201).json({ id: Number(result.lastInsertRowid), code, expiresAt, maxUses, warning: 'Copia el código ahora. Por seguridad no se almacena en texto visible.' });
});
router.get('/api/teacher/invitations', requireTeacher, (req, res) => {
  res.json(db.prepare('SELECT i.id,i.group_id,g.name AS group_name,i.created_at,i.expires_at,i.revoked_at,i.max_uses,i.uses FROM invite_codes i JOIN groups g ON g.id=i.group_id ORDER BY i.created_at DESC').all());
});
router.patch('/api/teacher/invitations/:id/revoke', requireTeacher, (req, res) => {
  const result = db.prepare('UPDATE invite_codes SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(new Date().toISOString(), Number(req.params.id));
  if (!result.changes) return res.status(404).json({ error: 'Código no encontrado o ya revocado.' });
  res.json({ mensaje: 'Código revocado.' });
});
router.get('/api/teacher/students', requireTeacher, (req, res) => {
  const status = ['pending','approved','rejected','suspended'].includes(req.query.status) ? req.query.status : null;
  const query = 'SELECT s.id,s.name,s.first_name,s.last_name,s.second_last_name,s.gender,s.email,s.status,s.created_at,s.updated_at,g.name AS group_name,s.group_id FROM students s JOIN groups g ON g.id=s.group_id';
  const rows = status ? db.prepare(query + ' WHERE s.status=? ORDER BY s.created_at DESC').all(status) : db.prepare(query + ' ORDER BY s.created_at DESC').all();
  res.json(rows);
});
router.patch('/api/teacher/students/:id', requireTeacher, async (req, res) => {
  const id = Number(req.params.id);
  const student = db.prepare('SELECT * FROM students WHERE id=?').get(id);
  if (!student) return res.status(404).json({ error: 'Alumno no encontrado.' });
  const status = ['pending','approved','rejected','suspended'].includes(req.body.status) ? req.body.status : student.status;
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : student.name;
  const groupId = req.body.groupId === undefined ? student.group_id : Number(req.body.groupId);
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (name.length < 2 || name.length > 100 || !Number.isInteger(groupId) || !db.prepare('SELECT id FROM groups WHERE id=?').get(groupId)) return res.status(400).json({ error: 'Datos del alumno no válidos.' });
  if (password && (password.length < 10 || password.length > 200)) return res.status(400).json({ error: 'La nueva contraseña debe tener entre 10 y 200 caracteres.' });
  const passwordHash = password ? await hashPassword(password) : student.password_hash;
  db.prepare('UPDATE students SET name=?,group_id=?,status=?,password_hash=?,updated_at=? WHERE id=?')
    .run(name, groupId, status, passwordHash, new Date().toISOString(), id);
  res.json({ mensaje: 'Alumno actualizado.' });
});
router.delete('/api/teacher/students/:id', requireTeacher, (req, res) => {
  const result = db.prepare('DELETE FROM students WHERE id=?').run(Number(req.params.id));
  if (!result.changes) return res.status(404).json({ error: 'Alumno no encontrado.' });
  res.json({ mensaje: 'Cuenta de alumno eliminada.' });
});
router.post('/api/teacher/students', requireTeacher, async (req, res) => {
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  const email = cleanEmail(req.body.email);
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const groupId = Number(req.body.groupId);
  if (name.length < 2 || name.length > 100 || !validEmail(email) || password.length < 10 || password.length > 200 || !db.prepare('SELECT id FROM groups WHERE id=? AND active=1').get(groupId)) return res.status(400).json({ error: 'Revisa nombre, correo, contraseña y grupo.' });
  if (db.prepare('SELECT id FROM teachers WHERE email=?').get(email)) return res.status(409).json({ error: 'Ese correo ya está asociado a la cuenta del profesor.' });
  try {
    const passwordHash = await hashPassword(password);
    const now = new Date().toISOString();
    const result = db.prepare('INSERT INTO students (group_id,name,email,password_hash,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(groupId, name, email, passwordHash, 'approved', now, now);
    res.status(201).json({ id: Number(result.lastInsertRowid), mensaje: 'Alumno creado y aprobado.' });
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'Ya existe una cuenta con ese correo.' });
    res.status(500).json({ error: 'No se pudo crear el alumno.' });
  }
});
router.get('/api/student/activities', requireStudent, (req, res) => {
  let activities = [];
  try { activities = JSON.parse(fs.readFileSync(path.join(storage, 'actividades.json'), 'utf8')); } catch {}
  const group = req.session.user.group;
  const studentId = Number(req.session.user.id);
  const studentName = String(req.session.user.name || '');
  const result = activities.filter(item => item.activa && String(item.grupo).trim().toLowerCase() === String(group).trim().toLowerCase())
    .map(item => {
      const submission = (item.entregas || []).find(delivery =>
        (Number(delivery.alumnoId) === studentId ||
          (!delivery.alumnoId && String(delivery.alumno || '').trim().toLowerCase() === studentName.trim().toLowerCase())) &&
        delivery.estado !== 'cancelada'
      );
      return {
        token: item.token,
        nombre: item.nombre,
        grupo: item.grupo,
        fechaCreacion: item.fechaCreacion,
        entregada: !!submission,
        fechaEntrega: submission ? submission.fecha : null,
        archivoEntregado: submission ? (submission.nombreOriginal || submission.archivo) : null
      };
    });
  res.json(result);
});
router.get('/api/student/me', requireStudent, (req, res) => res.json({ user: publicUser(req.session.user) }));

function validAttendanceDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
  const d = new Date(value + 'T12:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0,10) === value;
}
function isSchoolDay(value) {
  const day = new Date(value + 'T12:00:00Z').getUTCDay();
  return day !== 0 && day !== 6;
}
function seedAutomaticAbsences(groupId, startDate, endDate) {
  const today = mexicoDate();
  const end = endDate > today ? today : endDate;
  if (startDate > end) return;
  const students = db.prepare("SELECT id,created_at FROM students WHERE group_id=? AND status='approved'").all(groupId);
  const insert = db.prepare("INSERT OR IGNORE INTO attendance (student_id,group_id,attendance_date,status,source,marked_at,updated_at) VALUES (?,?,?,'absent','auto',?,?)");
  const now = new Date().toISOString();
  for (let cursor = new Date(startDate + 'T12:00:00Z'); cursor <= new Date(end + 'T12:00:00Z'); cursor.setUTCDate(cursor.getUTCDate()+1)) {
    const date = cursor.toISOString().slice(0,10);
    if (!isSchoolDay(date)) continue;
    for (const student of students) {
      const joined = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(student.created_at));
      if (date >= joined) insert.run(student.id, groupId, date, now, now);
    }
  }
}
function seedTodayAbsencesForAllGroups() {
  const today = mexicoDate();
  if (!isSchoolDay(today)) return;
  const groups = db.prepare('SELECT id FROM groups WHERE active=1').all();
  for (const group of groups) seedAutomaticAbsences(group.id, today, today);
}
// Se ejecuta al iniciar y periódicamente para registrar faltas aunque el profesor
// no abra el módulo. Un login posterior reemplaza solo las faltas automáticas.
seedTodayAbsencesForAllGroups();
const attendanceSeedTimer = setInterval(seedTodayAbsencesForAllGroups, 60 * 1000);
if (typeof attendanceSeedTimer.unref === 'function') attendanceSeedTimer.unref();
router.get('/api/teacher/attendance', requireTeacher, (req, res) => {
  const groupId = Number(req.query.groupId);
  const date = typeof req.query.date === 'string' ? req.query.date : mexicoDate();
  if (!Number.isInteger(groupId) || groupId < 1 || !validAttendanceDate(date)) return res.status(400).json({ error: 'Selecciona un grupo y una fecha válidos.' });
  const group = db.prepare('SELECT id,name FROM groups WHERE id=?').get(groupId);
  if (!group) return res.status(404).json({ error: 'Grupo no encontrado.' });
  if (isSchoolDay(date) && date <= mexicoDate()) seedAutomaticAbsences(groupId, date, date);
  const rows = db.prepare("SELECT s.id AS student_id,s.name,s.email,a.status,a.source,a.marked_at FROM students s LEFT JOIN attendance a ON a.student_id=s.id AND a.attendance_date=? WHERE s.group_id=? AND s.status='approved' ORDER BY s.name COLLATE NOCASE").all(date, groupId);
  res.json({ group, date, schoolDay: isSchoolDay(date) && date <= mexicoDate(), students: rows });
});
router.get('/api/teacher/attendance/summary', requireTeacher, (req, res) => {
  const groupId = Number(req.query.groupId);
  const startDate = typeof req.query.startDate === 'string' ? req.query.startDate : '';
  const endDate = typeof req.query.endDate === 'string' ? req.query.endDate : '';
  if (!Number.isInteger(groupId) || groupId < 1 || !validAttendanceDate(startDate) || !validAttendanceDate(endDate) || startDate > endDate) {
    return res.status(400).json({ error: 'Selecciona un grupo y un periodo válidos.' });
  }
  const group = db.prepare('SELECT id,name FROM groups WHERE id=?').get(groupId);
  if (!group) return res.status(404).json({ error: 'Grupo no encontrado.' });
  const span = (Date.parse(endDate+'T00:00:00Z')-Date.parse(startDate+'T00:00:00Z'))/86400000;
  if (span > 370) return res.status(400).json({ error: 'El periodo no puede superar 371 días.' });
  seedAutomaticAbsences(groupId, startDate, endDate);
  const schoolDays = [];
  for (let cursor=new Date(startDate+'T12:00:00Z'); cursor<=new Date((endDate < mexicoDate() ? endDate : mexicoDate())+'T12:00:00Z'); cursor.setUTCDate(cursor.getUTCDate()+1)) {
    const date=cursor.toISOString().slice(0,10);
    if (isSchoolDay(date)) schoolDays.push(date);
  }
  const students = db.prepare("SELECT s.id AS student_id,s.name,s.email, SUM(CASE WHEN a.status='present' THEN 1 ELSE 0 END) AS present, SUM(CASE WHEN a.status='late' THEN 1 ELSE 0 END) AS late, SUM(CASE WHEN a.status='absent' THEN 1 ELSE 0 END) AS absent FROM students s LEFT JOIN attendance a ON a.student_id=s.id AND a.group_id=? AND a.attendance_date BETWEEN ? AND ? WHERE s.group_id=? AND s.status='approved' GROUP BY s.id ORDER BY s.name COLLATE NOCASE").all(groupId,startDate,endDate,groupId);
  res.json({group,startDate,endDate,schoolDays:schoolDays.length,students});
});
router.put('/api/teacher/attendance', requireTeacher, (req, res) => {
  const groupId = Number(req.body.groupId);
  const date = typeof req.body.date === 'string' ? req.body.date : '';
  const records = Array.isArray(req.body.records) ? req.body.records : [];
  if (!Number.isInteger(groupId) || groupId < 1 || !/^\d{4}-\d{2}-\d{2}$/.test(date) || records.length > 500) return res.status(400).json({ error: 'Datos de asistencia no válidos.' });
  if (!db.prepare('SELECT id FROM groups WHERE id=?').get(groupId)) return res.status(404).json({ error: 'Grupo no encontrado.' });
  const allowed = new Set(['present','late','absent']);
  const upsert = db.prepare("INSERT INTO attendance (student_id,group_id,attendance_date,status,source,marked_at,updated_at) SELECT id,?,?,?,'manual',?,? FROM students WHERE id=? AND group_id=? AND status='approved' ON CONFLICT(student_id,attendance_date) DO UPDATE SET status=excluded.status,source='manual',updated_at=excluded.updated_at");
  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const record of records) {
      const studentId = Number(record.studentId);
      if (!Number.isInteger(studentId) || !allowed.has(record.status)) throw new Error('Hay un registro de asistencia no válido.');
      upsert.run(groupId, date, record.status, now, now, studentId, groupId);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    return res.status(400).json({ error: error.message || 'No se pudo guardar la asistencia.' });
  }
  res.json({ mensaje: 'Asistencia guardada correctamente.', actualizados: records.length });
});


module.exports = { router, sessionMiddleware, requireTeacher, requireStudent };
