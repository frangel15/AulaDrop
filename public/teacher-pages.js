(()=>{
const $=id=>document.getElementById(id);
const page=document.body.dataset.page;
async function api(url,opts={}){const r=await fetch(url,{headers:{'Content-Type':'application/json',...(opts.headers||{})},...opts});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||'Error en la solicitud');return d}
function el(tag,cls,txt){const n=document.createElement(tag);if(cls)n.className=cls;if(txt!==undefined)n.textContent=txt;return n}
function action(label,cls,fn){const b=el('button',cls,label);b.type='button';b.addEventListener('click',fn);return b}
const PAGE_SIZE=10,pageState=new Map();
function sortByName(items,selector=x=>x.name||''){return [...items].sort((a,b)=>String(selector(a)||'').localeCompare(String(selector(b)||''),'es-MX',{sensitivity:'base',numeric:true}))}
function appendPager(host,total,key,onPage){
 const pages=Math.max(1,Math.ceil(total/PAGE_SIZE));let current=Math.min(pageState.get(key)||1,pages);pageState.set(key,current);
 if(pages<=1)return;
 const footer=el('div','pagination');const info=el('span','pagination-info','Mostrando '+((current-1)*PAGE_SIZE+1)+'–'+Math.min(current*PAGE_SIZE,total)+' de '+total);
 const prev=action('← Anterior','neutral',()=>{pageState.set(key,current-1);onPage(current-1)}),next=action('Siguiente →','neutral',()=>{pageState.set(key,current+1);onPage(current+1)});
 prev.disabled=current===1;next.disabled=current===pages;
 const number=el('span','pagination-number','Página '+current+' de '+pages);footer.append(info,prev,number,next);host.append(footer);
}
function renderPaged(host,items,key,draw,emptyText){
 host.replaceChildren();if(!items.length){host.append(el('p','empty',emptyText));return}
 const pages=Math.max(1,Math.ceil(items.length/PAGE_SIZE));const current=Math.min(pageState.get(key)||1,pages);pageState.set(key,current);
 items.slice((current-1)*PAGE_SIZE,current*PAGE_SIZE).forEach((item,index)=>host.append(draw(item,(current-1)*PAGE_SIZE+index)));
 appendPager(host,items.length,key,next=>renderPaged(host,items,key,draw,emptyText));
}
let groups=[],students=[];
function dateLocal(){const d=new Date();return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')}
function setOptions(select,items,placeholder){if(!select)return;const previous=select.value;select.replaceChildren(new Option(placeholder,''));sortByName(items).forEach(x=>select.append(new Option(x.name,String(x.id))));if(items.some(x=>String(x.id)===previous))select.value=previous}
async function guard(){const s=await api('/api/auth/status');if(!s.authenticated||s.user.role!=='teacher'){location.href='/acceso.html';return false}const name=$('teacherName');if(name)name.textContent=s.user.name;return true}
async function loadBase(){[groups,students]=await Promise.all([api('/api/teacher/groups'),api('/api/teacher/students')]);groups=sortByName(groups);students=sortByName(students);if($('groupCount'))$('groupCount').textContent=groups.length;if($('studentCount'))$('studentCount').textContent=students.length;if($('pendingCount'))$('pendingCount').textContent=students.filter(s=>s.status==='pending').length;setOptions($('attendanceGroup'),groups,'Selecciona un grupo');setOptions($('studentGroup'),groups.filter(g=>g.active),'Selecciona un grupo')}
async function load(){try{if(!await guard())return;await loadBase();if(page==='groups')renderGroups();if(page==='requests')renderRequests();if(page==='students')renderStudents();if(page==='codes')renderCodeGroups();if(page==='attendance'){if(!$('attendanceDate').value)$('attendanceDate').value=dateLocal();$('attendanceGroup').addEventListener('change',()=>{loadAttendance();loadSummary()});$('attendanceDate').addEventListener('change',loadAttendance);$('periodStart').addEventListener('change',loadSummary);$('periodEnd').addEventListener('change',loadSummary);if(groups.length){$('attendanceGroup').value=String(groups.find(g=>g.active)?.id||groups[0].id);const today=dateLocal();$('periodEnd').value=today;$('periodStart').value=today.slice(0,8)+'01';await loadAttendance();await loadSummary()}}}catch(e){showToast('No se pudo cargar',e.message,'error')}}
function renderGroups(){
 const box=$('groups');
 renderPaged(box,groups,'groups',(g)=>{const card=el('article','activity');card.append(el('h3','',g.name),el('p','detail',(g.description||'Sin descripción')+' · '+g.students+' alumnos · '+(g.active?'Activo':'Inactivo')));const row=el('div','actions');row.append(action('Editar','neutral',async()=>{const name=prompt('Nombre del grupo',g.name);if(name===null)return;const description=prompt('Descripción',g.description||'');if(description===null)return;try{await api('/api/teacher/groups/'+g.id,{method:'PATCH',body:JSON.stringify({name,description})});await loadBase();renderGroups();showToast('Grupo actualizado',name)}catch(e){showToast('No se pudo editar',e.message,'error')}}));row.append(action(g.active?'Desactivar':'Activar','neutral',async()=>{try{await api('/api/teacher/groups/'+g.id,{method:'PATCH',body:JSON.stringify({active:!g.active})});await loadBase();renderGroups()}catch(e){showToast('No se pudo cambiar el grupo',e.message,'error')}}));row.append(action('Crear código','primary',()=>makeCode(g)));card.append(row);return card},'Todavía no hay grupos.');
}
function renderRequests(){
 const list=sortByName(students.filter(s=>s.status==='pending'));
 renderPaged($('requests'),list,'requests',(s)=>{const card=el('article','activity');card.append(el('strong','',s.name),el('p','detail',s.email+' · '+s.group_name));const row=el('div','actions');row.append(action('Aprobar','success',()=>changeStudent(s,{status:'approved'})),action('Rechazar','danger',async()=>{if(await askConfirm('Rechazar solicitud','¿Deseas rechazar la solicitud de '+s.name+'?','Rechazar',true))changeStudent(s,{status:'rejected'})}));card.append(row);return card},'No hay solicitudes pendientes.');
}

async function changeStudent(s,body){try{await api('/api/teacher/students/'+s.id,{method:'PATCH',body:JSON.stringify(body)});await loadBase();if(page==='requests')renderRequests();if(page==='students')renderStudents();showToast('Cambios guardados',s.name)}catch(e){showToast('No se pudo actualizar',e.message,'error')}}
function renderStudents(){
 renderPaged($('students'),students,'students',(s)=>{const card=el('article','activity');card.append(el('strong','',s.name),el('p','detail',s.email+' · '+s.group_name+' · '+s.status));const row=el('div','actions');row.append(action('Editar nombre/grupo','neutral',async()=>{const name=prompt('Nombre del alumno',s.name);if(name===null)return;const choices=groups.filter(g=>g.active);const group=prompt('ID del grupo:\n'+choices.map(g=>g.id+': '+g.name).join('\n'),String(s.group_id));if(group===null)return;if(!choices.some(g=>g.id===Number(group))){showToast('Grupo no válido','Revisa el ID seleccionado.','error');return}changeStudent(s,{name,groupId:Number(group)})}));row.append(action('Restablecer contraseña','neutral',async()=>{const password=prompt('Nueva contraseña (mínimo 10 caracteres)');if(password===null)return;if(password.length<10){showToast('Contraseña inválida','Debe tener al menos 10 caracteres.','error');return}changeStudent(s,{password})}));if(s.status==='approved')row.append(action('Suspender','danger',()=>changeStudent(s,{status:'suspended'})));else if(s.status==='suspended'||s.status==='rejected')row.append(action('Reactivar','success',()=>changeStudent(s,{status:'approved'})));row.append(action('Eliminar','danger',async()=>{if(await askConfirm('Eliminar alumno','Se eliminará la cuenta de '+s.name+'.','Eliminar',true)){try{await api('/api/teacher/students/'+s.id,{method:'DELETE'});await loadBase();renderStudents()}catch(e){showToast('No se pudo eliminar',e.message,'error')}}}));card.append(row);return card},'Aún no hay alumnos registrados.');
}

function renderCodeGroups(){
 const box=$('codeGroupList');const active=sortByName(groups.filter(g=>g.active));
 renderPaged(box,active,'code-groups',(g)=>{const row=el('div','activity');row.append(el('strong','',g.name));row.append(action('Generar código','primary',()=>makeCode(g)));return row},'Primero crea y activa un grupo.');
 loadCodes();
}

async function makeCode(g){const max=prompt('¿Cuántos registros permitirá? Deja vacío para ilimitado.','');if(max===null)return;const days=prompt('¿Cuántos días estará vigente? Deja vacío para que no expire.','');if(days===null)return;try{const d=await api('/api/teacher/groups/'+g.id+'/invitations',{method:'POST',body:JSON.stringify({maxUses:max||null,expiresDays:days||null})});const box=el('div','share-box invite-code-box');box.append(el('strong','',d.code),el('p','detail','Código de 8 caracteres para '+g.name+'. Cópialo ahora; no volverá a mostrarse.'));box.append(action('Copiar código','success',async()=>{try{await navigator.clipboard.writeText(d.code);showToast('Código copiado','Ya puedes compartirlo.')}catch{showToast('No se pudo copiar','Selecciona el código y cópialo manualmente.','warning')}}));$('codeGroupList')?.prepend(box);$('groups')?.prepend(box.cloneNode(true));loadCodes();showToast('Código generado','Guárdalo ahora, no se mostrará de nuevo.')}catch(e){showToast('No se pudo generar',e.message,'error')}}
async function loadCodes(){
 if(!$('codes'))return;
 try{const list=sortByName(await api('/api/teacher/invitations'),c=>c.group_name);renderPaged($('codes'),list,'codes',(c)=>{const card=el('article','activity');card.append(el('strong','',c.group_name),el('p','detail','Usos: '+c.uses+(c.max_uses?' / '+c.max_uses:' sin límite')+(c.expires_at?' · Vence: '+new Date(c.expires_at).toLocaleDateString('es-MX'):'')+(c.revoked_at?' · Revocado':'')));if(!c.revoked_at)card.append(action('Revocar código','danger',async()=>{try{await api('/api/teacher/invitations/'+c.id+'/revoke',{method:'PATCH'});loadCodes()}catch(e){showToast('No se pudo revocar',e.message,'error')}}));return card},'Aún no se han generado códigos.')}catch(e){showToast('No se pudieron cargar los códigos',e.message,'error')}
}

async function loadAttendance(){
 const groupId=$('attendanceGroup').value,date=$('attendanceDate').value,box=$('attendanceRoster');
 if(!groupId||!date){box.textContent='Selecciona grupo y fecha.';return}
 try{const d=await api('/api/teacher/attendance?groupId='+encodeURIComponent(groupId)+'&date='+encodeURIComponent(date));
 if(!d.schoolDay){box.replaceChildren(el('p','empty','La fecha seleccionada no es un día hábil o todavía es futura. No se contabiliza asistencia.'));return}
 renderPaged(box,sortByName(d.students),'attendance-roster',(s)=>{const row=el('div','attendance-row');const details=el('div','attendance-person');details.append(el('strong','',s.name),el('span','detail',s.email+(s.source==='manual'?' · Ajuste manual':s.source==='auto'?' · Registro automático':'')));const select=document.createElement('select');select.dataset.studentId=s.student_id;select.setAttribute('aria-label','Estado de asistencia de '+s.name);[['present','Presente'],['late','Retardo'],['absent','Falta']].forEach(([v,l])=>select.append(new Option(l,v)));select.value=s.status||'absent';select.addEventListener('change',()=>saveOneAttendance(s.student_id,select.value,select));row.append(details,select);return row},'No hay alumnos aprobados en este grupo.');
 }catch(e){box.textContent='No se pudo cargar: '+e.message}
}

async function saveOneAttendance(studentId,status,select){select.disabled=true;try{await api('/api/teacher/attendance',{method:'PUT',body:JSON.stringify({groupId:Number($('attendanceGroup').value),date:$('attendanceDate').value,records:[{studentId:Number(studentId),status}]})});showToast('Asistencia actualizada','El cambio se guardó automáticamente.');const person=select.parentElement.querySelector('.detail');person.textContent=person.textContent.replace(/ · (Ajuste manual|Registro automático)$/,'')+' · Ajuste manual';await loadSummary()}catch(e){showToast('No se guardó el cambio',e.message,'error')}finally{select.disabled=false}}
async function loadSummary(){
 const groupId=$('attendanceGroup')?.value,start=$('periodStart')?.value,end=$('periodEnd')?.value,box=$('attendanceSummary');if(!box)return;
 if(!groupId||!start||!end){box.textContent='Selecciona grupo y fechas del parcial.';return}if(start>end){box.textContent='La fecha de inicio no puede ser posterior al fin.';return}
 try{const d=await api('/api/teacher/attendance/summary?groupId='+encodeURIComponent(groupId)+'&startDate='+encodeURIComponent(start)+'&endDate='+encodeURIComponent(end));box.replaceChildren();box.append(el('p','field-help','Días hábiles contabilizados hasta hoy: '+d.schoolDays+'. Los días futuros no se cuentan.'));
 d.students=sortByName(d.students);if(!d.students.length){box.append(el('p','empty','No hay alumnos aprobados en este grupo.'));return}
 const wrap=el('div','table-scroll'),table=document.createElement('table');table.className='attendance-summary-table';const thead=document.createElement('thead'),hr=document.createElement('tr');['Alumno','Presentes','Retardos','Faltas'].forEach(x=>hr.append(el('th','',x)));thead.append(hr);const tbody=document.createElement('tbody');table.append(thead,tbody);wrap.append(table);box.append(wrap);
 const drawSummary=()=>{const current=Math.min(pageState.get('attendance-summary')||1,Math.max(1,Math.ceil(d.students.length/PAGE_SIZE)));pageState.set('attendance-summary',current);tbody.replaceChildren();d.students.slice((current-1)*PAGE_SIZE,current*PAGE_SIZE).forEach(s=>{const tr=document.createElement('tr');tr.append(el('td','',s.name),el('td','',String(s.present||0)),el('td','',String(s.late||0)),el('td','attendance-absence',String(s.absent||0)));tbody.append(tr)});const old=box.querySelector('.pagination');if(old)old.remove();appendPager(box,d.students.length,'attendance-summary',next=>{pageState.set('attendance-summary',next);drawSummary()})};drawSummary();
 }catch(e){box.textContent='No se pudo calcular el resumen: '+e.message}
}

if($('logout'))$('logout').addEventListener('click',async()=>{try{await api('/api/auth/logout',{method:'POST'});location.href='/acceso.html'}catch(e){showToast('No se pudo cerrar sesión',e.message,'error')}});
if($('groupForm'))$('groupForm').addEventListener('submit',async e=>{e.preventDefault();try{await api('/api/teacher/groups',{method:'POST',body:JSON.stringify({name:$('groupName').value,description:$('groupDescription').value})});$('groupForm').reset();await loadBase();renderGroups();showToast('Grupo creado','El grupo ya está disponible.')}catch(err){showToast('No se pudo crear el grupo',err.message,'error')}});
if($('studentForm'))$('studentForm').addEventListener('submit',async e=>{e.preventDefault();try{await api('/api/teacher/students',{method:'POST',body:JSON.stringify({name:$('studentName').value,email:$('studentEmail').value,password:$('studentPassword').value,groupId:Number($('studentGroup').value)})});$('studentForm').reset();await loadBase();renderStudents();showToast('Alumno creado','La cuenta ya está aprobada.')}catch(err){showToast('No se pudo crear el alumno',err.message,'error')}});
load();
})();