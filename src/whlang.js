'use strict';
// Warehouse screens in English (default) or Spanish.
// Language: the EN | ES switch on the receiving screens (cookie wh_lang) → else the user's default (staff_users.lang) → English.
// T('English text', { n: 3 }) returns the Spanish text when the language is Spanish; anything not in the list stays English.

const ES = {
  // shell
  'Receiving': 'Recepción', 'My profile': 'Mi perfil', 'Sign out': 'Cerrar sesión', 'Back': 'Atrás', 'Warehouse': 'Almacén',
  // profile
  'Details': 'Datos', 'Full name': 'Nombre completo', 'Email': 'Correo', 'Username': 'Usuario', '(ask an Admin to change it)': '(pídale a un Admin que lo cambie)',
  'Change password': 'Cambiar contraseña', 'Current password': 'Contraseña actual', 'New password (at least {n} characters)': 'Contraseña nueva (mínimo {n} caracteres)',
  'Repeat new password': 'Repita la contraseña nueva', 'Please choose your own password before you continue.': 'Elija su propia contraseña antes de continuar.',
  'Language': 'Idioma', 'Default language for the warehouse screens': 'Idioma predeterminado de las pantallas del almacén', 'Saved': 'Guardado',
  'You can also switch with EN | ES at the top of the receiving screens.': 'También puede cambiarlo con EN | ES arriba en las pantallas de recepción.',
  'Receipt': 'Recibo', 'Proof of delivery': 'Comprobante de entrega', 'Delivery order': 'Orden de entrega', 'Warehouse receipt': 'Recibo de almacén', 'Password changed': 'Contraseña cambiada',
  // list
  'Unloading now': 'Descargando ahora', 'Today': 'Hoy', 'Tomorrow': 'Mañana', 'Next 7 days': 'Próximos 7 días', 'no delivery': 'sin entrega',
  '{n} ctns counted': '{n} cajas contadas', '{n} cartons': '{n} cajas', 'Deliveries': 'Entregas', 'No deliveries booked yet.': 'Todavía no hay entregas programadas.',
  'Sent for review': 'Enviado a revisión', 'ctns': 'cajas', 'Continue': 'Continuar', 'View': 'Ver', 'Receive': 'Recibir',
  'Unloading · {got} of {exp} cartons · {pal}': 'Descargando · {got} de {exp} cajas · {pal}', 'Submitted — waiting for review': 'Enviado — esperando revisión', 'Done': 'Listo',
  // steps / arrival
  'Arrival photos': 'Fotos de llegada', 'Unload & count': 'Descargar y contar', 'Check & submit': 'Revisar y enviar',
  'Container': 'Contenedor', "Driver's papers": 'Papeles del chofer',
  'Doors closed: number + seal. Then doors open. At least 1.': 'Puertas cerradas: número + sello. Luego puertas abiertas. Mínimo 1.',
  'Delivery receipt / DO — every page. At least 1.': 'Recibo de entrega / DO — todas las páginas. Mínimo 1.',
  "Before you sign the driver's receipt": 'Antes de firmar el recibo del chofer', 'Container number is': 'El número de contenedor es',
  'Seal is intact': 'El sello está intacto', 'and reads': 'y dice', 'No damage to the doors or cargo you can see — photograph anything': 'Sin daños visibles en las puertas ni en la carga — tome foto de cualquier problema',
  'Write the arrival time on their receipt': 'Escriba la hora de llegada en su recibo', 'Seal number': 'Número de sello', 'should be {s}': 'debe ser {s}', 'optional': 'opcional',
  'e.g. {s}': 'p. ej. {s}', 'Arrived at': 'Hora de llegada', 'on the packing list': 'en la lista de empaque', 'Start unloading': 'Empezar a descargar',
  'Add at least one photo of': 'Agregue al menos una foto de', 'and': 'y', '+ Tap to add more': '+ Toque para agregar más',
  'number, seal, doors': 'número, sello, puertas', 'filed as POD': 'se archiva como POD', 'Add': 'Agregar', 'Delete photo': 'Borrar foto',
  'Delete this photo? This cannot be undone.': '¿Borrar esta foto? No se puede deshacer.', 'Added later': 'Agregada después', 'by {s}': 'por {s}',
  'Add photos — tap for the camera, or drop / paste': 'Agregar fotos — toque para usar la cámara, o arrastre / pegue',
  // container
  'Done — reviewed': 'Listo — revisado', 'Submitted': 'Enviado', '{got} of {exp} cartons': '{got} de {exp} cajas', 'all match': 'todo coincide',
  '{n} different': '{n} diferente(s)', 'of {n} cartons': 'de {n} cajas', 'pallets': 'tarimas', 'items started': 'artículos empezados',
  'Finished unloading — check': 'Terminé de descargar — revisar', '{n} · add more': '{n} · agregar más', 'Unloading': 'Descargando', 'Received': 'Recibido',
  // tally sheet
  'Item': 'Artículo', 'Pallets': 'Tarimas', '— type the cartons, Enter': '— escriba las cajas, Enter', 'Counted': 'Contado', 'List': 'Lista', 'Diff': 'Dif.',
  'Total': 'Total', 'loose': 'sueltas', 'Loose cartons, not on a pallet': 'Cajas sueltas, sin tarima', 'Remove': 'Quitar', 'photo': 'foto', 'match': 'coinciden',
  'Tip: type the cartons on a full pallet and press Enter. Click an item to add a pallet photo. Click × on a box to remove a wrong entry.': 'Consejo: escriba las cajas de una tarima llena y presione Enter. Haga clic en un artículo para agregar la foto de la tarima. Haga clic en × para quitar un dato equivocado.',
  'Finished — check & submit': 'Terminado — revisar y enviar', 'Arrival': 'Llegada', 'arrived {s}': 'llegó {s}', 'Seal': 'Sello', 'Started': 'Inicio',
  'Remove {what} ({n})?': '¿Quitar {what} ({n})?', 'the loose cartons': 'las cajas sueltas', 'pallet {n}': 'tarima {n}', 'Cartons on pallet #{n} of {s}': 'Cajas en la tarima #{n} de {s}',
  // item
  'counted': 'contadas', 'packing list': 'lista de empaque', 'over': 'de más', 'to go': 'faltan', 'Loose': 'Sueltas',
  'No pallets yet. Tap + Pallet when the first pallet is full.': 'Todavía no hay tarimas. Toque + Tarima cuando la primera tarima esté llena.',
  '+ Loose cartons': '+ Cajas sueltas', 'Loose cartons': 'Cajas sueltas', 'Cartons on this pallet': 'Cajas en esta tarima', 'Cartons not on a pallet': 'Cajas sin tarima',
  '(all left)': '(todas las que faltan)', 'Photo of the pallet': 'Foto de la tarima', 'Save': 'Guardar', 'Close': 'Cerrar', 'these loose cartons': 'estas cajas sueltas',
  // check
  'Check': 'Revisar', 'Check the count': 'Revisar el conteo', 'Everything matches the packing list': 'Todo coincide con la lista de empaque',
  '{n} different from the packing list': '{n} diferente(s) a la lista de empaque', 'list': 'lista', 'What happened?': '¿Qué pasó?', 'required': 'obligatorio',
  'e.g. 4 cartons missing, 2 crushed (counted)': 'p. ej. faltan 4 cajas, 2 aplastadas (contadas)', 'e.g. 6 extra cartons, not on the packing list': 'p. ej. 6 cajas de más, no están en la lista de empaque',
  'Photos': 'Fotos', 'labels, damage, the pallet': 'etiquetas, daños, la tarima', 'Note': 'Nota', 'Anything else about this container': 'Algo más sobre este contenedor',
  'Submit with differences': 'Enviar con diferencias', 'Submit — all match': 'Enviar — todo coincide', 'Keep counting': 'Seguir contando',
  // messages
  'Photos saved — start unloading': 'Fotos guardadas — empiece a descargar', '{n} added': '{n} agregada(s)', 'Photo deleted': 'Foto borrada',
  'Pallet saved — {n} cartons': 'Tarima guardada — {n} cajas', '{n} loose cartons added': '{n} cajas sueltas agregadas', 'Removed': 'Quitado',
  'Submitted — the office will review it': 'Enviado — la oficina lo va a revisar',
  'Take at least one photo of the container (number / seal)': 'Tome al menos una foto del contenedor (número / sello)',
  "Take a photo of the driver's papers (delivery order / POD)": 'Tome una foto de los papeles del chofer (orden de entrega / POD)',
  'This receiving is closed': 'Esta recepción está cerrada', 'No photo received': 'No se recibió ninguna foto', 'Item not found': 'Artículo no encontrado',
  'This receiving is already submitted': 'Esta recepción ya fue enviada', 'Enter the cartons': 'Escriba las cajas', 'Already submitted': 'Ya fue enviado',
  'Already marked delivered — this count is final': 'Ya está marcado como entregado — este conteo es final',
};
// plurals: [one, many]
const PLURAL = {
  item: { en: ['item', 'items'], es: ['artículo', 'artículos'] },
  pallet: { en: ['pallet', 'pallets'], es: ['tarima', 'tarimas'] },
  photo: { en: ['photo', 'photos'], es: ['foto', 'fotos'] },
  carton: { en: ['carton', 'cartons'], es: ['caja', 'cajas'] },
};

const LANGS = ['en', 'es'];
const norm = (v) => (LANGS.includes(String(v || '').toLowerCase()) ? String(v).toLowerCase() : null);
/** The language for the warehouse screens of this request. */
// For now Spanish is only for the Warehouse role; everyone else sees English.
const ROLES = ['warehouse'];
const allowed = (req) => ROLES.includes(req?.staff?.role || require('./staff').current()?.role);
function langOf(req) {
  if (!allowed(req)) return 'en';
  return norm(req?.cookies?.wh_lang) || norm(req?.staff?.lang) || 'en';
}
function tr(lang) {
  const es = lang === 'es';
  const fill = (s, v) => (v ? s.replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k]) : m)) : s);
  const T = (s, v) => fill(es && ES[s] != null ? ES[s] : s, v);
  T.lang = es ? 'es' : 'en';
  T.n = (n, word) => { const p = (PLURAL[word] || { en: [word, `${word}s`] })[T.lang] || PLURAL[word].en; return `${Number(n || 0).toLocaleString('en-US')} ${Number(n) === 1 ? p[0] : p[1]}`; };
  T.err = (msg) => { const m = String(msg || ''); if (!es) return m; if (ES[m]) return ES[m];
    const k = m.match(/^Keep at least one (.+) photo$/); if (k) return `Deje al menos una foto (${k[1] === 'container' ? 'contenedor' : 'papeles del chofer'})`;
    const n = m.match(/^Add a note for (.+) — counted (\d+), packing list (\d+)$/); if (n) return `Agregue una nota para ${n[1]} — contadas ${n[2]}, lista de empaque ${n[3]}`;
    return m; };
  // dates: weekday + short date in the language
  T.wk = (d) => (d ? new Date(`${String(d).slice(0, 10)}T12:00:00Z`).toLocaleDateString(es ? 'es-MX' : 'en-US', { weekday: 'short', timeZone: 'UTC' }).replace('.', '') : '');
  T.day = (d) => (d ? new Date(`${String(d).slice(0, 10)}T12:00:00Z`).toLocaleDateString(es ? 'es-MX' : 'en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).replace('.', '') : '—');
  return T;
}

module.exports = { ES, LANGS, ROLES, allowed, langOf, tr };
