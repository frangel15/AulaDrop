const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const storage = path.join(root, 'storage');
const base = 'http://127.0.0.1:3000';
fs.rmSync(storage, { recursive: true, force: true });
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
  try {
    await waitForServer();

    let r = await call('/api/auth/setup', {
      method: 'POST',
      body: { name: 'Profesor de prueba', email: 'teacher@example.test', password: 'TestPassword!123' }
    });
    assert(r.response.status === 201, 'No se pudo configurar el profesor: ' + JSON.stringify(r.data));
    const teacherCookie = r.cookie;

    const templateResponse = await fetch(base + '/api/teacher/exams/template', { headers: { Cookie: teacherCookie } });
    assert(templateResponse.ok && (templateResponse.headers.get('content-type') || '').includes('spreadsheetml'), 'No se pudo descargar la plantilla Excel.');
    const templateForm = new FormData();
    templateForm.append('file', await templateResponse.blob(), 'plantilla.xlsx');
    const previewResponse = await fetch(base + '/api/teacher/exams/preview', { method: 'POST', headers: { Cookie: teacherCookie }, body: templateForm });
    const previewData = await previewResponse.json();
    assert(previewResponse.ok && previewData.questions?.length === 2 && previewData.questions[1].type === 'true_false', 'No se pudo importar y validar la plantilla XLSX generada.');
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
    assert(/^[A-HJ-NP-Z2-9]{8}$/.test(code), 'El código nuevo no tiene exactamente 8 caracteres.');

    r = await call('/api/auth/register', {
      method: 'POST',
      body: { firstName: 'Alumno', lastName: 'De prueba', secondLastName: 'Escolar', gender: 'masculino', email: 'student@example.test', password: 'StudentPassword!123', inviteCode: code }
    });
    assert(r.response.status === 201, 'No se pudo registrar al alumno: ' + JSON.stringify(r.data));

    r = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'student@example.test', password: 'StudentPassword!123' }
    });
    assert(r.response.status === 403 && r.data.status === 'pending', 'Un alumno pendiente pudo entrar o no recibió el estado pendiente.');

    r = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'student@example.test', password: 'WrongPassword!123' }
    });
    assert(r.response.status === 401 && r.data.field === 'password', 'No se identificó correctamente una contraseña incorrecta.');

    r = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'missing@example.test', password: 'AnyPassword!123' }
    });
    assert(r.response.status === 404 && r.data.field === 'email', 'No se identificó correctamente un correo sin cuenta.');

    r = await call('/api/teacher/students?status=pending', { cookie: teacherCookie });
    assert(r.response.ok && r.data.length === 1, 'La solicitud pendiente no aparece en el panel del profesor.');
    assert(r.data[0].name === 'Alumno De prueba Escolar' && r.data[0].gender === 'masculino', 'No se guardaron correctamente los apellidos y el género del alumno.');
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

    r = await call('/api/teacher/exams', {
      method: 'POST', cookie: teacherCookie,
      body: { title: 'Evaluación de prueba', description: 'Prueba de CI', groupIds: [groupId],
        questions: [
          { question: '¿Cuánto es 2 + 2?', type: 'multiple_choice', options: ['4', '3'], correct: 'A' },
          { question: 'El agua moja.', type: 'true_false', options: ['Verdadero', 'Falso'], correct: 'A' }
        ]
      }
    });
    assert(r.response.status === 201, 'No se pudo crear un examen: ' + JSON.stringify(r.data));
    const examSlug = r.data.exam?.slug || r.data.slug;
    assert(examSlug, 'No se generó un enlace para el examen.');
    r = await call('/api/teacher/exams', { cookie: teacherCookie });
    assert(r.response.ok && r.data.some(item => item.slug === examSlug), 'El examen no aparece en el panel docente.');
    r = await call('/api/teacher/exams/' + (r.data.find(item => item.slug === examSlug).id) + '/status', {
      method: 'PATCH', cookie: teacherCookie, body: { active: true }
    });
    assert(r.response.ok, 'No se pudo publicar el examen.');
    r = await call('/api/student/exams', { cookie: studentCookie });
    assert(r.response.ok && r.data.some(item => item.slug === examSlug), 'El examen no aparece al alumno del grupo asignado.');
    r = await call('/api/student/exams/' + examSlug, { cookie: studentCookie });
    assert(r.response.ok && r.data.questions.length === 2, 'El alumno no pudo abrir el examen.');
    assert(!Object.hasOwn(r.data.questions[0], 'correct'), 'La respuesta correcta quedó expuesta al navegador del alumno.');
    r = await call('/api/student/exams/' + examSlug + '/submit', {
      method: 'POST', cookie: studentCookie, body: { answers: [0, 0] }
    });
    assert(r.response.ok && r.data.score === 10, 'La calificación automática no calculó 10/10.');
    const examScore = r.data.score;
    r = await call('/api/teacher/exams', { cookie: teacherCookie });
    const examId = r.data.find(item => item.slug === examSlug).id;
    r = await call('/api/teacher/exams/' + examId + '/results', { cookie: teacherCookie });
    assert(r.response.ok && r.data.results.length === 1 && r.data.results[0].score === examScore, 'El profesor no puede consultar los resultados.');
    r = await call('/api/teacher/exams/' + examId + '/export', { cookie: teacherCookie });
    assert(r.response.ok && (r.response.headers.get('content-type') || '').includes('spreadsheetml'), 'No se pudo exportar el resultado como archivo Excel.');
    r = await call('/api/teacher/exams', {
      method: 'POST', cookie: teacherCookie,
      body: { title: 'Segundo examen', groupIds: [groupId],
        questions: [{ question: 'Pregunta', type: 'multiple_choice', options: ['Sí', 'No'], correct: 'A' }]
      }
    });
    assert(r.response.status === 201, 'No se pudo crear el segundo examen.');
    const secondSlug = r.data.exam?.slug || r.data.slug;
    r = await call('/api/teacher/exams', { cookie: teacherCookie });
    const secondId = r.data.find(item => item.slug === secondSlug).id;
    r = await call('/api/teacher/exams/' + secondId + '/status', {
      method: 'PATCH', cookie: teacherCookie, body: { active: true }
    });
    assert(r.response.ok, 'No se pudo publicar el segundo examen.');
    r = await call('/api/student/exams/' + secondSlug, { cookie: studentCookie });
    assert(r.response.status === 429, 'No se aplicó el bloqueo de 30 minutos por IP.');

    r = await call('/api/actividades', {
      method: 'POST',
      cookie: teacherCookie,
      body: { grupo: 'Grupo de prueba', nombre: 'Actividad de CI' }
    });
    assert(r.response.status === 201, 'El profesor no pudo crear una actividad.');
    const token = r.data.token;

    r = await call('/api/student/activities', { cookie: studentCookie });
    assert(r.response.ok && r.data.some(item => item.token === token), 'La actividad del grupo no aparece al alumno.');
    const activityBeforeDelivery = r.data.find(item => item.token === token);
    assert(activityBeforeDelivery && activityBeforeDelivery.entregada === false, 'La actividad nueva debe aparecer como pendiente de entrega.');

    r = await call('/api/admin/actividades', { cookie: studentCookie });
    assert(r.response.status === 401, 'El alumno pudo consultar el panel administrativo.');

    const form = new FormData();
    form.append('archivo', new Blob(['entrega de prueba'], { type: 'text/plain' }), 'tarea.txt');
    r = await call('/api/entregas/' + token, { method: 'POST', cookie: studentCookie, formData: form });
    assert(r.response.ok, 'No se pudo entregar un archivo como alumno aprobado: ' + JSON.stringify(r.data));

    r = await call('/api/admin/actividades/' + token + '/entregas', { cookie: teacherCookie });
    assert(r.response.ok && r.data.length === 1, 'La entrega no aparece en el panel del profesor.');
    r = await call('/api/student/activities', { cookie: studentCookie });
    assert(r.response.ok && r.data.find(item => item.token === token)?.entregada === true, 'La actividad no cambió a entregada después de enviar el archivo.');
    r = await call('/api/admin/actividades/' + token + '/entregas', { cookie: teacherCookie });
    assert(Number(r.data[0].alumnoId) === Number(studentId), 'La entrega no quedó asociada al ID del alumno.');

    const duplicateForm = new FormData();
    duplicateForm.append('archivo', new Blob(['segundo archivo'], { type: 'text/plain' }), 'otro.txt');
    r = await call('/api/entregas/' + token, { method: 'POST', cookie: studentCookie, formData: duplicateForm });
    assert(r.response.status === 409, 'El alumno pudo enviar dos entregas activas.');

    r = await call('/api/student/activities/' + token + '/cancel-submission', { method: 'POST', cookie: studentCookie });
    assert(r.response.ok, 'El alumno no pudo cancelar su entrega.');

    const retryForm = new FormData();
    retryForm.append('archivo', new Blob(['archivo corregido'], { type: 'text/plain' }), 'corregido.txt');
    r = await call('/api/entregas/' + token, { method: 'POST', cookie: studentCookie, formData: retryForm });
    assert(r.response.ok, 'El alumno no pudo volver a enviar después de cancelar.');

    r = await call('/api/admin/actividades/' + token + '/entregas', { cookie: teacherCookie });
    assert(r.response.ok && r.data.length === 2 && r.data.some(item => item.estado === 'cancelada'), 'El historial no conservó la entrega cancelada.');

    r = await call('/api/teacher/attendance', { cookie: teacherCookie });
    assert(r.response.status === 400, 'El endpoint de asistencia aceptó parámetros incompletos.');
    r = await call('/api/teacher/attendance?groupId=' + groupId, { cookie: teacherCookie });
    assert(r.response.ok && r.data.students.some(item => Number(item.student_id) === Number(studentId) && item.status === 'present' && item.source === 'auto'), 'El inicio de sesión no registró asistencia automática.');

    r = await call('/api/teacher/attendance', {
      method: 'PUT', cookie: teacherCookie,
      body: { groupId, date: r.data.date, records: [{ studentId, status: 'late' }] }
    });
    assert(r.response.ok, 'El profesor no pudo modificar manualmente la asistencia.');
    r = await call('/api/teacher/attendance?groupId=' + groupId, { cookie: teacherCookie });
    assert(r.response.ok && r.data.students.some(item => Number(item.student_id) === Number(studentId) && item.status === 'late' && item.source === 'manual'), 'No se guardó la modificación manual de asistencia.');

    const periodStart = r.data.date.slice(0, 8) + '01';
    r = await call('/api/teacher/attendance/summary?groupId=' + groupId + '&startDate=' + periodStart + '&endDate=' + r.data.date, { cookie: teacherCookie });
    assert(r.response.ok && r.data.students.some(item => Number(item.student_id) === Number(studentId) && Number(item.late) === 1), 'El resumen del parcial no contabilizó el retardo.');

    r = await call('/api/auth/logout', { method: 'POST', cookie: studentCookie });
    assert(r.response.ok, 'No se pudo cerrar sesión.');

    console.log('Prueba de humo correcta: autenticación, grupos, invitaciones, entrega única con cancelación/reintento y asistencia automática/manual.');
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
