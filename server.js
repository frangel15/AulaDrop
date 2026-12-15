
const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const archiverModule = require('archiver');
const archiver = archiverModule.default || archiverModule;
const { router: authRouter, sessionMiddleware, requireTeacher, requireStudent } = require('./auth');
const examsRouter = require('./exams');

const app = express();
const PORT = 3000;
const uploadLocks = new Set();

const STORAGE = path.join(__dirname, 'storage');
const ACTIVITIES_FILE = path.join(STORAGE, 'actividades.json');

if (!fs.existsSync(STORAGE)) {
    fs.mkdirSync(STORAGE, { recursive: true });
}

// ======================================
// ACTIVIDADES: CARGAR Y GUARDAR
// ======================================

function loadActivities() {
    if (!fs.existsSync(ACTIVITIES_FILE)) return [];

    try {
        return JSON.parse(
            fs.readFileSync(ACTIVITIES_FILE, 'utf8')
        );
    } catch {
        return [];
    }
}

function saveActivities(activities) {
    fs.writeFileSync(
        ACTIVITIES_FILE,
        JSON.stringify(activities, null, 2),
        'utf8'
    );
}

// ======================================
// FUNCIONES AUXILIARES
// ======================================

function cleanName(value) {
    return value
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 60) || 'Sin_nombre';
}


function getNetworkAddresses() {
    const interfaces = os.networkInterfaces();
    const addresses = [];

    for (const name of Object.keys(interfaces)) {
        for (const item of interfaces[name] || []) {
            if (
                item.family === 'IPv4' &&
                !item.internal
            ) {
                addresses.push(item.address);
            }
        }
    }

    return [...new Set(addresses)];
}

// Generar nuevamente los enlaces usando la IP actual del equipo.
// El token de la actividad no cambia al cerrar o reabrirla.
function getActivityLinks(activity) {
    const route = `/entrega/${activity.token}`;

    return {
        enlaceLocal: `http://localhost:${PORT}${route}`,
        enlaces: getNetworkAddresses().map(ip =>
            `http://${ip}:${PORT}${route}`
        )
    };
}

function getActivityFolder(activity) {
    const group = cleanName(activity.carpetaGrupo);
    const name = cleanName(activity.carpetaActividad);

    return path.join(STORAGE, group, name);
}

// ======================================
// CONFIGURACIÓN DE ARCHIVOS
// ======================================

const ALLOWED_EXTENSIONS = [
    '.pdf', '.doc', '.docx',
    '.xls', '.xlsx',
    '.ppt', '.pptx',
    '.txt', '.csv',
    '.jpg', '.jpeg', '.png',
    '.zip', '.html', '.css', '.js'
];

const upload = multer({
    storage: multer.memoryStorage(),

    limits: {
        fileSize: 25 * 1024 * 1024
    },

    fileFilter: (req, file, callback) => {
        const extension =
            path.extname(file.originalname).toLowerCase();

        if (!ALLOWED_EXTENSIONS.includes(extension)) {
            return callback(
                new Error('Tipo de archivo no permitido.')
            );
        }

        callback(null, true);
    }
});

// ======================================
// CONFIGURACIÓN GENERAL
// ======================================

app.use(express.json());
app.use(sessionMiddleware);
app.use(authRouter);
app.use(examsRouter);
app.use(express.static(path.join(__dirname, 'public')));

// ======================================
// INICIO Y ESTADO DEL SERVIDOR
// ======================================

app.get('/api/status', (req, res) => {
    res.json({
        estado: 'activo',
        aplicacion: 'AulaDrop'
    });
});

// ======================================
// PANEL DEL PROFESOR
// ======================================

// Consultar todas las actividades
app.get('/api/admin/actividades', requireTeacher, (req, res) => {
    const activities = loadActivities();

    const result = activities.map(activity => ({
        token: activity.token,
        grupo: activity.grupo,
        nombre: activity.nombre,
        activa: activity.activa,
        fechaCreacion: activity.fechaCreacion,
        entregas: activity.entregas || [],
        totalEntregas: (activity.entregas || []).length,
        ...getActivityLinks(activity)
    }));

    res.json(result);
});

// Crear actividad
app.post('/api/actividades', requireTeacher, (req, res) => {
    const { grupo, nombre } = req.body;

    if (
        typeof grupo !== 'string' ||
        typeof nombre !== 'string' ||
        !grupo.trim() ||
        !nombre.trim() ||
        grupo.length > 80 ||
        nombre.length > 100
    ) {
        return res.status(400).json({
            error: 'Escribe un grupo y nombre de actividad válidos.'
        });
    }

    const activities = loadActivities();

    const activity = {
        token: crypto.randomUUID(),
        grupo: grupo.trim(),
        nombre: nombre.trim(),
        carpetaGrupo: cleanName(grupo),
        carpetaActividad: cleanName(nombre),
        activa: true,
        fechaCreacion: new Date().toISOString(),
        entregas: []
    };

    activities.push(activity);
    saveActivities(activities);

    const enlaces = getNetworkAddresses().map(ip =>
        `http://${ip}:${PORT}/entrega/${activity.token}`
    );

    res.status(201).json({
        mensaje: 'Actividad creada correctamente.',
        actividad: activity.nombre,
        token: activity.token,
        enlaceLocal:
            `http://localhost:${PORT}/entrega/${activity.token}`,
        enlaces
    });
});

// ======================================
// CERRAR Y ABRIR ACTIVIDADES
// ======================================

app.patch(
    '/api/admin/actividades/:token/estado',
    requireTeacher,
    (req, res) => {

        const { activa } = req.body;

        if (typeof activa !== 'boolean') {
            return res.status(400).json({
                error: 'Estado de actividad inválido.'
            });
        }

        const activities = loadActivities();

        const index = activities.findIndex(
            item => item.token === req.params.token
        );

        if (index === -1) {
            return res.status(404).json({
                error: 'Actividad no encontrada.'
            });
        }

        activities[index].activa = activa;
        saveActivities(activities);

        res.json({
            mensaje: activa
                ? 'Actividad abierta correctamente.'
                : 'Actividad cerrada correctamente.',
            activa
        });
    }
);

// ======================================
// CONSULTAR ENTREGAS
// ======================================

app.get(
    '/api/admin/actividades/:token/entregas',
    requireTeacher,
    (req, res) => {

        const activity = loadActivities().find(
            item => item.token === req.params.token
        );

        if (!activity) {
            return res.status(404).json({
                error: 'Actividad no encontrada.'
            });
        }

        // Asignar número de versión por alumno, incluyendo entregas antiguas
        // que todavía no tengan guardado explícitamente ese dato.
        const versiones = new Map();
        const entregas = (activity.entregas || []).map(entrega => {
            const clave = cleanName(entrega.alumno || 'Sin_nombre').toLowerCase();
            const siguiente = (versiones.get(clave) || 0) + 1;
            versiones.set(clave, siguiente);

            return {
                ...entrega,
                version: entrega.version || siguiente
            };
        });

        res.json(entregas);
    }
);

// Descargar un archivo individual
app.get(
    '/api/admin/actividades/:token/archivo/:archivo',
    requireTeacher,
    (req, res) => {

        const activity = loadActivities().find(
            item => item.token === req.params.token
        );

        if (!activity) {
            return res.status(404).json({
                error: 'Actividad no encontrada.'
            });
        }

        const archivo = path.basename(req.params.archivo);

        const registrado = (activity.entregas || []).some(
            entrega => entrega.archivo === archivo
        );

        if (!registrado) {
            return res.status(404).json({
                error: 'Archivo no encontrado.'
            });
        }

        const ruta = path.join(
            getActivityFolder(activity),
            archivo
        );

        if (!fs.existsSync(ruta)) {
            return res.status(404).json({
                error: 'El archivo ya no existe.'
            });
        }

        res.download(ruta);
    }
);

// ======================================
// DESCARGAR TODA UNA ACTIVIDAD EN ZIP
// ======================================

app.get(
    '/api/admin/actividades/:token/zip',
    requireTeacher,
    (req, res) => {

        const activity = loadActivities().find(
            item => item.token === req.params.token
        );

        if (!activity) {
            return res.status(404).json({
                error: 'Actividad no encontrada.'
            });
        }

        const folder = getActivityFolder(activity);

        if (!fs.existsSync(folder)) {
            return res.status(404).json({
                error: 'No hay archivos para descargar.'
            });
        }

        if (!(activity.entregas || []).length) {
            return res.status(404).json({
                error: 'Esta actividad todavía no tiene entregas.'
            });
        }

        res.setHeader(
            'Content-Type',
            'application/zip'
        );

        res.setHeader(
            'Content-Disposition',
            `attachment; filename="${cleanName(activity.nombre)}.zip"`
        );

        const archive = archiver('zip', {
            zlib: { level: 9 }
        });

        archive.on('error', error => {
            console.error('Error al crear ZIP:', error);
            if (!res.headersSent) {
                res.status(500).end();
            } else {
                res.destroy(error);
            }
        });

        archive.pipe(res);

        // Añadir solamente los archivos registrados
        for (const entrega of activity.entregas || []) {
            const filename = path.basename(entrega.archivo);
            const filepath = path.join(folder, filename);

            if (fs.existsSync(filepath)) {
                archive.file(filepath, {
                    name: filename
                });
            }
        }

        archive.finalize();
    }
);

// ======================================
// ELIMINAR ACTIVIDAD Y SUS ENTREGAS
// ======================================

app.delete(
    '/api/admin/actividades/:token',
    requireTeacher,
    async (req, res) => {
        const lockKey = req.params.token + ':' + req.session.user.id;
        if (uploadLocks.has(lockKey)) return res.status(409).json({ error: 'Tu entrega se está procesando. Espera un momento.' });
        uploadLocks.add(lockKey);
        try {
            const activities = loadActivities();

            const index = activities.findIndex(
                item => item.token === req.params.token
            );

            if (index === -1) {
                return res.status(404).json({
                    error: 'Actividad no encontrada.'
                });
            }

            const activity = activities[index];
            const folder = getActivityFolder(activity);

            // Eliminar únicamente los archivos registrados
            for (const entrega of activity.entregas || []) {
                const filename = path.basename(entrega.archivo);
                const filepath = path.join(folder, filename);

                if (fs.existsSync(filepath)) {
                    await fs.promises.unlink(filepath);
                }
            }

            activities.splice(index, 1);
            saveActivities(activities);

            // Eliminar carpetas si quedaron vacías
            if (fs.existsSync(folder)) {
                const files = await fs.promises.readdir(folder);

                if (files.length === 0) {
                    await fs.promises.rmdir(folder);

                    const parent = path.dirname(folder);

                    if (
                        parent !== STORAGE &&
                        fs.existsSync(parent)
                    ) {
                        const remaining =
                            await fs.promises.readdir(parent);

                        if (remaining.length === 0) {
                            await fs.promises.rmdir(parent);
                        }
                    }
                }
            }

            res.json({
                mensaje: 'Actividad y sus entregas eliminadas correctamente.'
            });

        } catch (error) {
            console.error(error);

            res.status(500).json({
                error: 'No se pudo eliminar la actividad.'
            });
        }
    }
);

// ======================================
// PÁGINA PÚBLICA DE ENTREGA
// ======================================

app.get('/entrega/:token', (req, res) => {
    res.sendFile(
        path.join(__dirname, 'public', 'entrega.html')
    );
});

// Consultar actividad para el alumno
app.get('/api/actividades/:token', (req, res) => {
    const activity = loadActivities().find(
        item => item.token === req.params.token
    );

    if (!activity) {
        return res.status(404).json({
            error: 'Actividad no encontrada.'
        });
    }

    res.json({
        nombre: activity.nombre,
        grupo: activity.grupo,
        activa: activity.activa
    });
});

// ======================================
// RECIBIR TRABAJOS
// ======================================

app.post(
    '/api/entregas/:token',
    requireStudent,
    upload.single('archivo'),
    async (req, res) => {
        const lockKey = req.params.token + ':' + req.session.user.id;
        if (uploadLocks.has(lockKey)) return res.status(409).json({ error: 'Tu entrega se está procesando. Espera un momento.' });
        uploadLocks.add(lockKey);
        try {
            const activities = loadActivities();

            const index = activities.findIndex(
                item => item.token === req.params.token
            );

            if (index === -1) {
                return res.status(404).json({
                    error: 'Actividad no encontrada.'
                });
            }

            const activity = activities[index];

            if (!activity.activa) {
                return res.status(403).json({
                    error: 'Esta actividad ya no recibe trabajos.'
                });
            }

            const nombreAlumno = req.session.user.name;
            const alumnoId = req.session.user.id;
            const grupoAlumno = String(req.session.user.group || '').trim().toLowerCase();
            const grupoActividad = String(activity.grupo || '').trim().toLowerCase();

            if (!grupoAlumno || grupoAlumno !== grupoActividad) {
                return res.status(403).json({
                    error: 'Esta actividad no pertenece a tu grupo.'
                });
            }

            const previousSubmission = (activity.entregas || []).find(entrega =>
                (Number(entrega.alumnoId) === Number(alumnoId) ||
                 (!entrega.alumnoId && cleanName(entrega.alumno || '').toLowerCase() === cleanName(nombreAlumno).toLowerCase())) &&
                entrega.estado !== 'cancelada'
            );
            if (previousSubmission) {
                return res.status(409).json({ error: 'Ya tienes una entrega activa. Cancélala si necesitas corregir tu archivo.' });
            }

            if (!req.file) {
                return res.status(400).json({
                    error: 'Selecciona un archivo.'
                });
            }

            const extension =
                path.extname(req.file.originalname).toLowerCase();

            const folder = getActivityFolder(activity);

            await fs.promises.mkdir(folder, {
                recursive: true
            });

            // Cada envío recibe un nombre único; nunca reemplaza una versión anterior.
            const version = (activity.entregas || []).filter(entrega =>
                Number(entrega.alumnoId) === Number(alumnoId) ||
                (!entrega.alumnoId && cleanName(entrega.alumno || '').toLowerCase() === cleanName(nombreAlumno).toLowerCase())
            ).length + 1;

            const filename =
                `${cleanName(nombreAlumno)}_v${version}_${Date.now()}_` +
                `${crypto.randomBytes(3).toString('hex')}${extension}`;

            const filepath = path.join(folder, filename);

            await fs.promises.writeFile(
                filepath,
                req.file.buffer,
                { flag: 'wx' }
            );

            activities[index].entregas.push({
                alumno: nombreAlumno,
                alumnoId,
                archivo: filename,
                nombreOriginal: req.file.originalname,
                fecha: new Date().toISOString(),
                version,
                estado: 'activa'
            });

            saveActivities(activities);

            console.log(
                `Entrega recibida: ${nombreAlumno} - ${filename}`
            );

            res.json({
                mensaje: '¡Tu trabajo se recibió correctamente!'
            });

        } catch (error) {
            console.error(error);

            res.status(500).json({
                error: 'No se pudo guardar el archivo.'
            });
        } finally {
            uploadLocks.delete(lockKey);
        }
    }
);

// ======================================
// Consultar y cancelar la entrega activa del alumno.
app.get('/api/student/activities/:token/submission', requireStudent, (req, res) => {
    const activity = loadActivities().find(item => item.token === req.params.token);
    if (!activity) return res.status(404).json({ error: 'Actividad no encontrada.' });
    if (String(req.session.user.group || '').trim().toLowerCase() !== String(activity.grupo || '').trim().toLowerCase()) return res.status(403).json({ error: 'Esta actividad no pertenece a tu grupo.' });
    const submission = (activity.entregas || []).find(entrega =>
        (Number(entrega.alumnoId) === Number(req.session.user.id) ||
         (!entrega.alumnoId && cleanName(entrega.alumno || '').toLowerCase() === cleanName(req.session.user.name).toLowerCase())) &&
        entrega.estado !== 'cancelada'
    );
    res.json({ submission: submission ? { nombreOriginal: submission.nombreOriginal || submission.archivo, fecha: submission.fecha, estado: submission.estado || 'activa' } : null, activa: !!activity.activa });
});
app.post('/api/student/activities/:token/cancel-submission', requireStudent, (req, res) => {
    const activities = loadActivities();
    const index = activities.findIndex(item => item.token === req.params.token);
    if (index < 0) return res.status(404).json({ error: 'Actividad no encontrada.' });
    const activity = activities[index];
    if (String(req.session.user.group || '').trim().toLowerCase() !== String(activity.grupo || '').trim().toLowerCase()) return res.status(403).json({ error: 'Esta actividad no pertenece a tu grupo.' });
    const submission = (activity.entregas || []).find(entrega =>
        (Number(entrega.alumnoId) === Number(req.session.user.id) ||
         (!entrega.alumnoId && cleanName(entrega.alumno || '').toLowerCase() === cleanName(req.session.user.name).toLowerCase())) &&
        entrega.estado !== 'cancelada'
    );
    if (!submission) return res.status(404).json({ error: 'No tienes una entrega activa que cancelar.' });
    submission.estado = 'cancelada';
    submission.fechaCancelacion = new Date().toISOString();
    saveActivities(activities);
    res.json({ mensaje: 'Entrega cancelada. Ya puedes enviar un archivo nuevo.' });
});

// MANEJO DE ERRORES
// ======================================

app.use((error, req, res, next) => {
    console.error(error);

    if (error instanceof multer.MulterError) {
        const message = error.code === 'LIMIT_FILE_SIZE'
            ? 'El archivo supera el límite de 25 MB.'
            : 'No se pudo recibir el archivo.';

        return res.status(400).json({
            error: message
        });
    }

    if (error) {
        return res.status(400).json({
            error: error.message
        });
    }

    next();
});

// ======================================
// INICIAR SERVIDOR
// ======================================

app.listen(PORT, '0.0.0.0', () => {
    console.log('================================');
    console.log('       AULADROP ACTIVO');
    console.log('================================');
    console.log(`Servidor: http://localhost:${PORT}`);
    console.log('Almacenamiento:', STORAGE);
    console.log('Esperando conexiones...');
});
