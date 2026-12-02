const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const storage = path.join(root, 'storage');
const base = 'http://127.0.0.1:3000';
const server = spawn(process.execPath, [path.join(root, 'server.js')], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
let serverOutput = '';
server.stdout.on('data', chunk => { serverOutput += chunk.toString(); });
server.stderr.on('data', chunk => { serverOutput += chunk.toString(); });

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
async function call(route, options = {}) {
  const headers = { ...(options.cookie ? { Cookie: options.cookie } : {}), ...(options.headers || {}) };
  let body = options.body;
  if (body && !options.formData && typeof body !== 'string') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const response = await fetch(base + route, {
    method: options.method || 'GET',
    headers,
    body: options.formData || body
  });
  const data = await response.json().catch(() => ({}));
  const setCookie = response.headers.get('set-cookie');
  return { response, data, cookie: setCookie ? setCookie.split(';')[0] : options.cookie || null };
}
async function waitForServer() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(base + '/api/status');
      if (r.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('El servidor no inició. ' + serverOutput);
}

(async () => {
  fs.rmSync(storage, { recursive: true, force: true });
  try {
    await waitForServer();

    let r = await call('/api/auth/setup', {
      method: 'POST',
      body: { name: 'Profesor de prueba', email: 'teacher@example.test', password: 'TestPassword!123' }
    });
    assert(r.response.status === 201, 'No se pudo configurar el profesor: ' + JSON.stringify(r.data));
    const teacherCookie = r.cookie;
    assert(teacherCookie, 'No se generó cookie de sesión del profesor.');

    r = await call('/api/teacher/groups', { cookie: teacherCookie });
    assert(r.response.ok, 'El profesor no pudo consultar grupos.');
    r = await call('/api/teacher/groups', {
      method: 'POST',
      cookie: teacherCookie,
      body: { name: 'Grupo de prueba', description: 'Grupo para CI' }
    });
    assert(r.response.status === 201, 'No se pudo crear el grupo: ' + JSON.stringify(r.data));
    const groupId = r.data.id;

    r = await call('/api/teacher/groups/' + groupId + '/invitations', {
      method: 'POST',
      cookie: teacherCookie,
      body: { maxUses: 2, expiresDays: 2 }
    });
    assert(r.response.status === 201 && r.data.code, 'No se pudo generar invitación.');
    const code = r.data.code;

    r = await call('/api/auth/register', {
      method: 'POST',
      body: { name: 'Alumno de prueba', email: 'student@example.test', password: 'StudentPassword!123', inviteCode: code }
    });
    assert(r.response.status === 201, 'No se pudo registrar al alumno: ' + JSON.stringify(r.data));

    r = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'student@example.test', password: 'StudentPassword!123' }
    });
    assert(r.response.status === 403 && r.data.status === 'pending', 'Un alumno pendiente pudo entrar o no recibió el estado pendiente.');

    r = await call('/api/teacher/students?status=pending', { cookie: teacherCookie });
    assert(r.response.ok && r.data.length === 1, 'La solicitud pendiente no aparece en el panel del profesor.');
    const studentId = r.data[0].id;

    r = await call('/api/teacher/students/' + studentId, {
      method: 'PATCH',
      cookie: teacherCookie,
      body: { status: 'approved' }
    });
    assert(r.response.ok, 'No se pudo aprobar al alumno.');

    r = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'student@example.test', password: 'StudentPassword!123' }
    });
    assert(r.response.ok && r.data.user.role === 'student', 'El alumno aprobado no pudo iniciar sesión.');
    const studentCookie = r.cookie;

    r = await call('/api/actividades', {
      method: 'POST',
      cookie: teacherCookie,
      body: { grupo: 'Grupo de prueba', nombre: 'Actividad de CI' }
    });
    assert(r.response.status === 201, 'El profesor no pudo crear una actividad.');
    const token = r.data.token;

    r = await call('/api/student/activities', { cookie: studentCookie });
    assert(r.response.ok && r.data.some(item => item.token === token), 'La actividad del grupo no aparece al alumno.');

    r = await call('/api/admin/actividades', { cookie: studentCookie });
    assert(r.response.status === 401, 'El alumno pudo consultar el panel administrativo.');

    const form = new FormData();
    form.append('archivo', new Blob(['entrega de prueba'], { type: 'text/plain' }), 'tarea.txt');
    r = await call('/api/entregas/' + token, { method: 'POST', cookie: studentCookie, formData: form });
    assert(r.response.ok, 'No se pudo entregar un archivo como alumno aprobado: ' + JSON.stringify(r.data));

    r = await call('/api/admin/actividades/' + token + '/entregas', { cookie: teacherCookie });
    assert(r.response.ok && r.data.length === 1, 'La entrega no aparece en el panel del profesor.');
    assert(Number(r.data[0].alumnoId) === Number(studentId), 'La entrega no quedó asociada al ID del alumno.');

    r = await call('/api/auth/logout', { method: 'POST', cookie: studentCookie });
    assert(r.response.ok, 'No se pudo cerrar sesión.');

    console.log('Prueba de humo correcta: profesor, grupo, invitación, aprobación, acceso de alumno y entrega.');
  } catch (error) {
    console.error(error.stack || error);
    console.error(serverOutput);
    process.exitCode = 1;
  } finally {
    server.kill('SIGTERM');
    await new Promise(resolve => {
      if (server.exitCode !== null) return resolve();
      server.once('exit', resolve);
      setTimeout(resolve, 3000);
    });
    fs.rmSync(storage, { recursive: true, force: true });
  }
})();
