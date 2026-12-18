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
  '(all left)': '(todas las que faltan)', 'Photo of the pallet': 'Foto de la tarima', 'Photo of the loose cartons': 'Foto de las cajas sueltas', 'Save': 'Guardar', 'Close': 'Cerrar', 'these loose cartons': 'estas cajas sueltas',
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
  // shipping (outbound)
  'Ready': 'Listo', 'Ready for the driver': 'Listo para el chofer', 'Mark ready': 'Marcar listo', 'Where are the pallets?': '¿Dónde están las tarimas?',
  '{n} pallets, wrapped and labelled. Pick the spot so anyone can find them when the driver comes.': '{n} tarimas, emplayadas y etiquetadas. Elija el lugar para que cualquiera las encuentre cuando llegue el chofer.',
  'Spot': 'Lugar', 'Or another spot': 'U otro lugar', 'Skip': 'Omitir', 'Moved?': '¿Se movieron?', 'Add the spot': 'Agregar el lugar', 'Pallets are at': 'Las tarimas están en',
  'Ready — pallets at {s}': 'Listo — tarimas en {s}', 'Pick-up today — not ready yet': 'Recogida hoy — todavía no está listo',
  'Labels not printed yet': 'Etiquetas aún no impresas', 'Labels printed': 'Etiquetas impresas', 'Labels not printed yet — our 4×6 labels as a backup': 'Etiquetas aún no impresas — nuestras etiquetas 4×6 de respaldo',
  'Labels not printed yet — ask the office before you start': 'Etiquetas aún no impresas — pregunte a la oficina antes de empezar',
  'Carton labels on': 'Etiquetas en las cajas', 'MIXED': 'MIXTA', "Not enough stock": "Falta mercancía", "Not enough stock?": "¿Falta mercancía?", "Decide: ship short, wait for stock, or found": "Decidir: enviar incompleto, esperar mercancía o encontrado", "Waiting for the warehouse manager — do not load the truck": "Esperando al gerente del almacén — no cargar el camión", "Decide": "Decidir", "Waiting for stock": "Esperando mercancía", "pick-up": "recogida", "new pick-up": "nueva recogida", "Ships short": "Se envía incompleto", "Decided by": "Decidido por", "short": "faltan", "How many cartons are there of each item? Leave empty the items that are complete. The warehouse manager is told right away.": "¿Cuántas cajas hay de cada artículo? Deja vacíos los artículos completos. Se avisa al gerente del almacén de inmediato.", "order": "pedido", "there are…": "hay…", "Why": "Motivo", "No stock": "Sin mercancía", "Damaged": "Dañado", "Photo": "Foto", "Report to the warehouse manager": "Avisar al gerente del almacén", "Confirm and inform": "Confirmar e informar", "Look for missing cartons": "Buscar cajas que faltan", "1 carton missing": "Falta 1 caja", "{n} cartons missing": "Faltan {n} cajas", "Container": "Contenedor", "Delivered": "Entregado", "Counted": "Contadas", "{a} of {b}": "{a} de {b}", "Note from the office": "Nota de la oficina", "Where were they? (optional)": "¿Dónde estaban? (opcional)", "Look for {n} cartons": "Buscar {n} cajas", "delivered": "entregado", "Found them": "Las encontré", "Not found": "No están", "Note (optional) — e.g. on pallet #4": "Nota (opcional) — p. ej. en la tarima #4", "Thanks — the office is told the cartons were found": "Gracias — se avisa a la oficina que se encontraron las cajas", "Thanks — the office is told": "Gracias — se avisa a la oficina", "Ordered": "Pedido", "On pallets": "En tarimas", "Missing": "Faltan", "Not enough?": "¿Falta?", "Not enough": "Falta", "How many cartons are there in total?": "¿Cuántas cajas hay en total?", "{n} short": "faltan {n}", "If all other items are on pallets, the PO is marked Ready. The warehouse manager is told right away.": "Si los demás artículos están en tarimas, el PO queda Listo. Se avisa al gerente del almacén de inmediato.", "Reported — all other items are on pallets, the PO is marked Ready. Do not load the truck until the warehouse manager decides.": "Avisado — los demás artículos están en tarimas, el PO queda Listo. No cargues el camión hasta que decida el gerente del almacén.", "Only items not fully on pallets are shown. How many cartons are there in total? Leave empty if the item is complete.": "Solo se muestran los artículos que no están completos en tarimas. ¿Cuántas cajas hay en total? Deja vacío si el artículo está completo.", "Reported — the warehouse manager decides: ship short or wait. Do not load the truck yet.": "Avisado — el gerente del almacén decide: enviar incompleto o esperar. No cargues el camión todavía.", "Short": "Falta", 'Pallet label on (2 sides)': 'Etiqueta de tarima puesta (2 lados)', 'Already loading': 'Ya se está cargando',
  '{n} pallets, wrapped and labelled.': '{n} tarimas, emplayadas y etiquetadas.', 'Where are the pallets? (optional)': '¿Dónde están las tarimas? (opcional)',
  'Photo of the pallets': 'Foto de las tarimas', 'optional — all pallets together': 'opcional — todas las tarimas juntas',
  'Tap an item to build its pallet': 'Toque un artículo para armar su tarima', 'Cartons on this pallet': 'Cajas en esta tarima',
  '+ Add another item (mixed pallet)': '+ Agregar otro artículo (tarima mixta)', 'Best: one item per pallet — mix only a few leftover cartons.': 'Mejor: un artículo por tarima — mezcle solo pocas cajas sobrantes.',
  'Shipping': 'Envíos', 'No date': 'Sin fecha', 'Pallet labels (4×6) to print': 'Etiquetas de tarima (4×6) para imprimir', 'Labels': 'Etiquetas', 'Order': 'Pedido',
  'pick-up': 'recogida', 'Load': 'Carga', 'Routing plan vs built': 'Plan de ruta vs armado', 'of {n} pallets': 'de {n} tarimas', 'of {n} lb': 'de {n} lb',
  'Different from the routing — tell the office before the truck leaves:': 'Diferente al plan de ruta — avise a la oficina antes de que salga el camión:',
  'Pallets: {n} built · {got} of {need} cartons': 'Tarimas: {n} armadas · {got} de {need} cajas', 'Truck loading · {a} of {b} pallets on': 'Cargando camión · {a} de {b} tarimas arriba',
  'Shipped': 'Enviado', 'plt': 'tar', 'Start': 'Empezar', 'Loading now': 'Cargando ahora', 'Pick up today': 'Recogida hoy', 'Pick-ups': 'Recogidas', 'No pick-ups planned.': 'No hay recogidas programadas.',
  'pcs': 'pzs', 'pcs/ctn': 'pzs/caja', 'on pallets': 'en tarimas', 'Remove pallet {n} ({c} ctns)?': '¿Quitar la tarima {n} ({c} cajas)?',
  'No pallets yet. Tap + Pallet when the first pallet is wrapped and has its sticker.': 'Todavía no hay tarimas. Toque + Tarima cuando la primera tarima esté emplayada y con su etiqueta.',
  'Load truck': 'Cargar camión', 'Build pallets': 'Armar tarimas', 'of {n}': 'de {n}', 'Cartons of {s}': 'Cajas de {s}', 'Cartons of each item on this pallet': 'Cajas de cada artículo en esta tarima', '{n} left': 'faltan {n}',
  'Weight': 'Peso', 'lb · optional': 'lb · opcional', 'Height': 'Altura', 'in · optional': 'pulg · opcional', 'Save pallet': 'Guardar tarima', 'Pallet {n} saved — {c} cartons': 'Tarima {n} guardada — {c} cajas',
  'Photo of the wrapped pallet': 'Foto de la tarima emplayada', 'the wrapped pallet': 'la tarima emplayada', 'The sticker must be readable in the photo': 'La etiqueta debe leerse en la foto',
  'Build the pallets first': 'Primero arme las tarimas', 'Before the driver leaves': 'Antes de que se vaya el chofer', 'Trailer number is': 'El número de caja/tráiler es',
  'All {n} pallets are on the truck — tick each one': 'Las {n} tarimas están en el camión — marque cada una', 'The driver signed the BOL: {p} pallets, {c} cartons': 'El chofer firmó el BOL: {p} tarimas, {c} cajas',
  'Tick every pallet on the truck': 'Marque cada tarima en el camión', 'Tick each pallet as it goes on': 'Marque cada tarima al subirla', 'Already saved': 'Ya guardadas',
  'Truck': 'Camión', 'Trailer number, then the pallets inside. At least 1.': 'Número del tráiler, luego las tarimas adentro. Mínimo 1.', 'Signed BOL — every page. At least 1.': 'BOL firmado — todas las páginas. Mínimo 1.',
  'Trailer #': 'Tráiler #', 'Seal #': 'Sello #', 'Anything the office should know': 'Algo que la oficina deba saber', 'Truck left — shipped': 'El camión salió — enviado',
  'Shipped — the office has been told': 'Enviado — se avisó a la oficina', 'trailer': 'tráiler', 'Different from the routing': 'Diferente al plan de ruta',
  'Loading time': 'Tiempo de carga', 'First pallet → truck left': 'Primera tarima → salida del camión', 'Routing plan': 'Plan de ruta', 'Shipped by': 'Enviado por', 'Truck and BOL': 'Camión y BOL',
  'Order details and history →': 'Detalles e historial del pedido →', 'Back to Shipping': 'Volver a Envíos', 'Review shipment': 'Revisar envío', 'BOL says': 'El BOL dice', 'order': 'pedido', 'Truck': 'Camión', 'Trucks': 'Camiones', 'One truck': 'Un camión', 'Load': 'Carga', '{a} of {b} ready': '{a} de {b} listos', '{n} POs': '{n} POs', 'Loading': 'Cargando', 'Building': 'Armando', 'Load truck — when all POs are ready': 'Cargar camión — cuando todos los POs estén listos', 'BOL from the office': 'BOL de la oficina', 'One truck with PO {p}': 'Un camión con PO {p}', 'Not all cartons are on pallets': 'Faltan cajas en tarimas', '{a} of {b} on': '{a} de {b} arriba', 'One truck photo and one signed BOL for all POs': 'Una foto del camión y un BOL firmado para todos los POs', 'Truck left — ships all {n} POs': 'El camión salió — envía los {n} POs', 'Truck shipped with {n} POs — the office has been told': 'Camión enviado con {n} POs — la oficina ya sabe', 'Search PO, SO or customer': 'Buscar PO, SO o cliente', 'Letters': 'Letras', 'Clear': 'Borrar', '1 order': '1 pedido', '{n} orders': '{n} pedidos', 'No order with “{q}”': 'Ningún pedido con “{q}”', 'Open': 'Abrir', 'Older shipped': 'Enviados antes', 'Print label': 'Imprimir etiqueta', 'with these cartons': 'con estas cajas', 'Enter the cartons first': 'Primero escribe las cajas', 'Reprint all labels': 'Reimprimir todas las etiquetas', 'You built {n} pallets — the first labels may say “of {p}”.': 'Armaste {n} tarimas — las primeras etiquetas pueden decir “de {p}”.', 'Pallet': 'Tarima', 'Loaded': 'Cargada', 'Signed BOL': 'BOL firmado', 'Report with items and pallets (PDF)': 'Reporte con artículos y tarimas (PDF)',
  'Take a photo of the wrapped pallet': 'Tome una foto de la tarima emplayada', 'Take a photo of the truck (trailer number)': 'Tome una foto del camión (número del tráiler)',
  "Take a photo of the driver's papers (signed BOL)": 'Tome una foto de los papeles del chofer (BOL firmado)', 'Already shipped': 'Ya fue enviado', 'Pallet not found': 'Tarima no encontrada',
  'Not saved yet — it goes with the form': 'Aún no guardada — se envía con el formulario',
  'The pallet you are building has cartons but no photo — take the pallet photo first.': 'La tarima que está armando tiene cajas pero no foto — tome primero la foto de la tarima.',
  'The pallet you are building has a photo but no cartons — enter its cartons first.': 'La tarima que está armando tiene foto pero no cajas — escriba primero sus cajas.',
};
// plurals: [one, many]
const PLURAL = {
  item: { en: ['item', 'items'], es: ['artículo', 'artículos'] },
  'pallets': 'tarimas', '≈ {n} pallets: usual for a {b} — no carton data yet': '≈ {n} tarimas: lo normal para un {b} — aún sin datos de cajas', 'container': 'contenedor',
  '≈ {n} pallets: {k} items from carton data, {m} estimated': '≈ {n} tarimas: {k} artículos con datos de cajas, {m} estimados',
  // history
  'History': 'Historial', 'Waiting review': 'Esperando revisión', '{n} different': '{n} diferentes', 'All match': 'Todo coincide', 'Container, PO or SKU…': 'Contenedor, PO o SKU…',
  'Search': 'Buscar', 'With differences': 'Con diferencias', 'All': 'Todos', 'Nothing found.': 'No se encontró nada.', 'No receivings yet.': 'Todavía no hay recepciones.',
  'received': 'recibido', 'of {n} ctns': 'de {n} cajas', 'different': 'diferentes', 'Items': 'Artículos', 'Receiving report': 'Reporte de recepción',
  // what's inside
  "What's inside": 'Qué trae', 'Coming — delivery not booked yet': 'En camino — entrega sin programar', 'Arrived': 'Llegó', 'Delivery not booked yet': 'Entrega sin programar',
  'Start receiving': 'Empezar a recibir', 'cartons': 'cajas', 'pieces': 'piezas', 'Items — biggest first': 'Artículos — de mayor a menor', '{n} pcs/ctn': '{n} pzs/caja', '{n} pcs': '{n} pzs',
  'Total': 'Total', 'Papers': 'Papeles', 'Print the list': 'Imprimir la lista', "Looking doesn't start anything.": 'Ver esto no inicia nada.',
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
    const nl = m.match(/^(\d+) cartons are not on a pallet yet$/); if (nl) return `${nl[1]} cajas todavía no están en una tarima`;
    const tk = m.match(/^Tick pallet (.+) — is it on the truck\?$/); if (tk) return `Marque la tarima ${tk[1]} — ¿está en el camión?`;
    return m; };
  // dates: weekday + short date in the language
  T.wk = (d) => (d ? new Date(`${String(d).slice(0, 10)}T12:00:00Z`).toLocaleDateString(es ? 'es-MX' : 'en-US', { weekday: 'short', timeZone: 'UTC' }).replace('.', '') : '');
  T.day = (d) => (d ? new Date(`${String(d).slice(0, 10)}T12:00:00Z`).toLocaleDateString(es ? 'es-MX' : 'en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).replace('.', '') : '—');
  return T;
}

module.exports = { ES, LANGS, ROLES, allowed, langOf, tr };
