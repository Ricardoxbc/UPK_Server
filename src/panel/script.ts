/**
 * JS del panel (sin dependencias): pestañas, buscadores y filtros, confirmaciones con la lista exacta de clientes, subidas con
 * progreso y ayudas de los formularios. Va en String.raw: se escribe como JavaScript normal (una sola barra invertida), sin
 * comillas invertidas ni interpolaciones. `npm run build` comprueba su sintaxis (scripts/checkPanelScript.ts): un error aquí
 * deja sin efecto TODO el archivo, incluida la confirmación antes de publicar.
 */
export const PANEL_SCRIPT = String.raw`
document.documentElement.classList.add('js');
function each(list, fn) { Array.prototype.forEach.call(list, fn); }
// ---------- Pestañas de una página ----------
// La elegida va en el # de la dirección; al volver de guardar (?ok= / ?error=) se abre la última usada.
each(document.querySelectorAll('[data-tabs]'), function (bar) {
  var links = bar.querySelectorAll('a[data-tab]');
  var key = 'tab:' + location.pathname;
  function show(name) {
    var found = false;
    each(links, function (a) { if (a.getAttribute('data-tab') === name) found = true; });
    if (!found) return false;
    each(links, function (a) {
      var on = a.getAttribute('data-tab') === name;
      a.classList.toggle('active', on);
      if (on) a.setAttribute('aria-current', 'true'); else a.removeAttribute('aria-current');
    });
    each(document.querySelectorAll('[data-tab-panel]'), function (p) { p.classList.toggle('active', p.getAttribute('data-tab-panel') === name); });
    try { sessionStorage.setItem(key, name); } catch (e) {}
    return true;
  }
  each(links, function (a) {
    a.addEventListener('click', function (e) {
      e.preventDefault();
      show(a.getAttribute('data-tab'));
      history.replaceState(null, '', location.pathname + location.search + '#' + a.getAttribute('data-tab'));
    });
  });
  var saved = null;
  if (/[?&](ok|error)=/.test(location.search)) { try { saved = sessionStorage.getItem(key); } catch (e) {} }
  function fromHash() { return location.hash && show(location.hash.slice(1)); }
  if (!fromHash() && !(saved && show(saved))) show(links[0].getAttribute('data-tab'));
  window.addEventListener('hashchange', fromHash);
});
// ---------- Buscador y filtros de una tabla ----------
// <div data-filter="#tabla"> con input[data-q] y botones [data-flag]; filas con data-search y data-flags.
// Filas de grupo (data-group) con miembros (data-parent): plegadas salvo data-open.
function plain(s) { return s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, ''); }
each(document.querySelectorAll('[data-filter]'), function (bar) {
  var table = document.querySelector(bar.getAttribute('data-filter'));
  if (!table) return;
  var input = bar.querySelector('[data-q]'), chips = bar.querySelectorAll('[data-flag]');
  var rows = table.querySelectorAll('tbody > tr:not([data-static])');
  var flag = '';
  var empty = document.createElement('tr');
  empty.innerHTML = '<td class="empty" colspan="20">Nada coincide con la búsqueda.</td>';
  empty.hidden = true;
  table.querySelector('tbody').appendChild(empty);
  function apply() {
    var words = plain(input ? input.value.trim() : '').split(/\s+/).filter(Boolean);
    var filtering = words.length > 0 || !!flag;
    var shown = 0, parents = {}, open = {};
    each(rows, function (r) { if (r.hasAttribute('data-group') && r.hasAttribute('data-open')) open[r.getAttribute('data-group')] = true; });
    function matches(r) {
      var text = r._text || (r._text = plain(r.textContent + ' ' + (r.getAttribute('data-search') || '')));
      if (flag && (' ' + (r.getAttribute('data-flags') || '') + ' ').indexOf(' ' + flag + ' ') < 0) return false;
      return words.every(function (w) { return text.indexOf(w) >= 0; });
    }
    each(rows, function (r) {
      var parent = r.getAttribute('data-parent');
      if (r.hasAttribute('data-group')) return;
      var ok = matches(r);
      if (ok && parent) parents[parent] = true;
      r.hidden = filtering ? !ok : !!parent && !open[parent];
      if (!r.hidden) shown++;
    });
    each(rows, function (r) {
      if (!r.hasAttribute('data-group')) return;
      var id = r.getAttribute('data-group');
      r.hidden = filtering && !parents[id] && !(!flag && matches(r));
      if (!r.hidden) shown++;
    });
    empty.hidden = shown > 0 || rows.length === 0;
  }
  if (input) {
    input.addEventListener('input', apply);
    // El buscador puede estar dentro de un formulario (elegir clientes): Enter no debe enviarlo
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') e.preventDefault(); });
  }
  each(chips, function (chip) {
    chip.addEventListener('click', function () {
      flag = chip.getAttribute('data-flag');
      each(chips, function (x) { x.classList.toggle('active', x === chip); x.setAttribute('aria-pressed', String(x === chip)); });
      apply();
    });
  });
  each(table.querySelectorAll('[data-toggle-group]'), function (btn) {
    btn.addEventListener('click', function () {
      var row = btn.closest('tr');
      var on = row.toggleAttribute('data-open');
      btn.setAttribute('aria-expanded', String(on));
      apply();
    });
  });
  apply();
});
// Fila entera como enlace (el enlace de verdad sigue dentro, para el teclado)
document.addEventListener('click', function (e) {
  var row = e.target.closest && e.target.closest('tr[data-href]');
  if (!row || e.target.closest('a,button,input,select,label,summary') || String(getSelection())) return;
  if (e.ctrlKey || e.metaKey) window.open(row.getAttribute('data-href')); else location.href = row.getAttribute('data-href');
});
// En el teléfono las filas de table.stack son tarjetas: cada celda lleva el título de su columna
each(document.querySelectorAll('table.stack'), function (table) {
  var titles = [];
  each(table.querySelectorAll('thead th'), function (th) { titles.push(th.textContent); });
  each(table.querySelectorAll('tbody tr'), function (tr) {
    each(tr.children, function (td, i) { if (!td.hasAttribute('colspan')) td.setAttribute('data-label', titles[i] || ''); });
  });
});
(function () {
  // Menú horizontal del teléfono: deja a la vista la página actual
  var active = document.querySelector('aside nav a.active');
  if (active && innerWidth <= 860) active.parentNode.scrollLeft = active.offsetLeft - 60;
  // Saltar a un cliente: al elegirlo de la lista no hace falta pulsar Enter
  var jump = document.querySelector('.jump input');
  if (jump) jump.addEventListener('input', function () {
    var v = jump.value;
    each(document.querySelectorAll('#client-list option'), function (o) { if (o.value === v && v.length > 1) jump.exact = v; });
  });
  if (jump) jump.addEventListener('change', function () { if (jump.exact === jump.value) jump.form.submit(); });
})();
// ---------- Selección de clientes ----------
document.querySelectorAll('[data-picker]').forEach(function (picker) {
  var boxes = picker.querySelectorAll('input[name=clientIds]');
  var count = picker.querySelector('[data-count]');
  function refresh() {
    var n = 0; boxes.forEach(function (b) { if (b.checked) n++; });
    count.textContent = n + ' seleccionado(s)';
  }
  picker.querySelectorAll('[data-select]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var mode = btn.getAttribute('data-select');
      // Con el buscador puesto, «Marcar…» no toca las filas ocultas; «Desmarcar todos» sí las incluye
      boxes.forEach(function (b) {
        if (mode !== 'none' && b.closest('tr').hidden) return;
        b.checked = mode === 'all' || (mode === 'global' && b.getAttribute('data-kind') === 'global');
      });
      refresh();
    });
  });
  boxes.forEach(function (b) { b.addEventListener('change', refresh); });
  refresh();
});
// Texto legible de la expresión cron del servicio de sincronización (casos comunes)
function cronText(v) {
  v = v.trim();
  if (!v) return 'Vacío: cada 5 minutos (valor por defecto del servicio)';
  var p = v.split(/\s+/);
  if (p.length !== 5) return 'No válida: deben ser 5 campos (minuto hora día mes día-semana)';
  var m = p[0], h = p[1], num = /^\d+$/, rango = /^(\d+)-(\d+)$/;
  function cada(x) { var r = /^\*\/(\d+)$/.exec(x); return r ? +r[1] : (x === '*' ? 1 : null); }
  function hh(x) { return ('0' + x).slice(-2); }
  function min(n) { return n === 1 ? 'Cada minuto' : 'Cada ' + n + ' minutos'; }
  if (p.slice(2).join(' ') !== '* * *') return 'Personalizada (limita día, mes o día de la semana): ' + v;
  if (cada(m) && h === '*') return min(cada(m));
  if (cada(m) && rango.test(h)) { var r = rango.exec(h); return min(cada(m)) + ', de ' + hh(r[1]) + ':00 a ' + hh(r[2]) + ':59'; }
  if (num.test(m) && h === '*') return 'Cada hora, en el minuto ' + m;
  if (num.test(m) && cada(h)) return 'Cada ' + cada(h) + ' horas, en el minuto ' + m;
  if (num.test(m) && num.test(h)) return 'Todos los días a las ' + hh(h) + ':' + hh(m);
  return 'Personalizada: ' + v;
}
document.querySelectorAll('input[data-cron]').forEach(function (input) {
  var out = input.parentNode.querySelector('[data-cron-text]');
  function refresh() { out.textContent = cronText(input.value); }
  input.addEventListener('input', refresh);
  refresh();
});
document.querySelectorAll('form[data-confirm-clients]').forEach(function (form) {
  form.addEventListener('submit', function (e) {
    var publish = form.querySelector('[name=publish]');
    var willPublish = form.hasAttribute('data-published') || (publish && publish.checked);
    if (!willPublish) return;
    var ids = [];
    form.querySelectorAll('input[name=clientIds]:checked').forEach(function (b) { ids.push(b.value); });
    var custom = [];
    form.querySelectorAll('input[name=clientIds]:checked[data-kind=custom]').forEach(function (b) { custom.push(b.value); });
    var msg = 'Esta versión quedará disponible SOLO para ' + ids.length + ' cliente(s):\n\n' + ids.join(', ');
    if (custom.length) msg += '\n\nATENCIÓN: tienen hoy una versión personalizada: ' + custom.join(', ');
    if (!confirm(msg + '\n\n¿Continuar?')) e.preventDefault();
  });
});
// Asignar configuración de IA a varios clientes: confirmar con la lista exacta
document.querySelectorAll('form[data-confirm-assign]').forEach(function (form) {
  form.addEventListener('submit', function (e) {
    var ids = [];
    form.querySelectorAll('input[name=clientIds]:checked').forEach(function (b) { ids.push(b.value); });
    if (!ids.length) { alert('Marque al menos un cliente.'); e.preventDefault(); return; }
    if (!confirm('Se reemplazará la configuración de IA de ' + ids.length + ' cliente(s):\n\n' + ids.join(', ') + '\n\n¿Continuar?')) e.preventDefault();
  });
});
document.querySelectorAll('form[data-confirm]').forEach(function (form) {
  form.addEventListener('submit', function (e) { if (!confirm(form.dataset.confirm)) e.preventDefault(); });
});
// Versión del segundo plano por cliente: confirmar con la lista exacta
document.querySelectorAll('form[data-confirm-runner]').forEach(function (form) {
  form.addEventListener('submit', function (e) {
    var ids = [];
    form.querySelectorAll('input[name=clientIds]:checked').forEach(function (b) { ids.push(b.value); });
    if (!ids.length) { alert('Marque al menos un cliente.'); e.preventDefault(); return; }
    var select = form.querySelector('select[name=versionId]');
    if (!confirm('Segundo plano: ' + select.options[select.selectedIndex].text + '\n\nSOLO para ' + ids.length + ' cliente(s):\n' + ids.join(', ') + '\n\n¿Continuar?')) e.preventDefault();
  });
});
// Dominio propio: confirmar con la lista exacta de quién cambia
document.querySelectorAll('form[data-confirm-address]').forEach(function (form) {
  form.addEventListener('submit', function (e) {
    var go = [], back = [];
    form.querySelectorAll('input[name=clientIds]').forEach(function (b) {
      if (b.checked && b.dataset.was === '0') go.push(b.value);
      if (!b.checked && b.dataset.was === '1') back.push(b.value);
    });
    if (!go.length && !back.length) return;
    var msg = '';
    if (go.length) msg += 'Pasan a ' + form.dataset.confirmAddress + ':\n' + go.join(', ') + '\n\n';
    if (back.length) msg += 'Vuelven a la dirección de siempre:\n' + back.join(', ') + '\n\n';
    if (!confirm(msg + '¿Continuar?')) e.preventDefault();
  });
});
// ---------- Subidas con progreso ----------
// Los formularios con archivo se envían por XHR: barra de progreso real, botones deshabilitados,
// sin doble envío y aviso si se cierra la pestaña. Al terminar se sigue la redirección del servidor.
function mb(n) { return (n / 1048576).toFixed(1) + ' MB'; }
var uploading = false;
window.addEventListener('beforeunload', function (e) { if (uploading) { e.preventDefault(); e.returnValue = ''; } });
document.querySelectorAll('form[enctype="multipart/form-data"]').forEach(function (form) {
  form.addEventListener('submit', function (e) {
    if (e.defaultPrevented || !window.FormData || !window.XMLHttpRequest) return;
    e.preventDefault();
    if (uploading) return;
    var file = form.querySelector('input[type=file]');
    var total = file && file.files && file.files[0] ? file.files[0].size : 0;
    var buttons = form.querySelectorAll('button, input[type=submit]');
    var box = form.querySelector('.upload-progress');
    if (!box) {
      box = document.createElement('div');
      box.className = 'upload-progress';
      box.innerHTML = '<div data-text></div><div class="bar"><i></i></div>';
      form.appendChild(box);
    }
    var text = box.querySelector('[data-text]'), bar = box.querySelector('.bar i');
    function busy(on) {
      uploading = on;
      buttons.forEach(function (b) { b.disabled = on; if (on) b.setAttribute('aria-busy', 'true'); else b.removeAttribute('aria-busy'); });
    }
    function fail(msg) {
      busy(false);
      box.classList.remove('indeterminate');
      text.textContent = '';
      var s = document.createElement('b'); s.style.color = 'var(--err)'; s.textContent = msg; text.appendChild(s);
    }
    var xhr = new XMLHttpRequest();
    xhr.open('POST', form.action);
    xhr.upload.onprogress = function (ev) {
      var t = ev.lengthComputable ? ev.total : total;
      if (!t) return;
      var pct = Math.min(100, Math.round(ev.loaded * 100 / t));
      bar.style.width = pct + '%';
      text.textContent = 'Subiendo… ' + pct + '% · ' + mb(ev.loaded) + ' de ' + mb(t) + '. No cierre esta pestaña.';
    };
    xhr.upload.onload = function () {
      box.classList.add('indeterminate');
      text.textContent = 'Archivo recibido. El servidor está verificando el archivo y la firma…';
    };
    xhr.onload = function () {
      if (xhr.status >= 200 && xhr.status < 400 && xhr.responseURL) {
        uploading = false;
        window.location.href = xhr.responseURL;
      } else {
        fail('El servidor respondió con error ' + xhr.status + '. Intente de nuevo.');
      }
    };
    xhr.onerror = function () { fail('Se perdió la conexión durante la subida. Intente de nuevo.'); };
    var data = new FormData(form);
    busy(true);
    box.classList.remove('indeterminate');
    bar.style.width = '0';
    text.textContent = 'Preparando la subida…';
    xhr.send(data);
  });
});
// Formularios normales: evita el doble envío deshabilitando los botones justo después de enviar
document.querySelectorAll('form').forEach(function (form) {
  if (form.getAttribute('enctype') === 'multipart/form-data') return;
  form.addEventListener('submit', function (e) {
    if (e.defaultPrevented || form.method.toLowerCase() !== 'post') return;
    var b = form.querySelectorAll('button');
    setTimeout(function () { b.forEach(function (x) { x.disabled = true; x.setAttribute('aria-busy', 'true'); }); }, 0);
  });
});
// Usuario de MongoDB del cliente (Sincronización → Configurar): el script y la URI se arman aquí con la
// base, la URI y la contraseña del formulario. La contraseña no tiene name: no se envía ni se guarda.
(function () {
  var box = document.querySelector('[data-mongo-helper]');
  var uriIn = document.querySelector('input[name=UPK_MONGODB_URI]');
  var dbIn = document.querySelector('input[name=UPK_MONGODB_DB]');
  var passIn = document.getElementById('mongo-pass');
  if (!box || !uriIn || !dbIn || !passIn) return;
  var user = box.getAttribute('data-user');
  var scriptOut = document.getElementById('mongo-script');
  var uriOut = document.getElementById('mongo-uri');
  var useBtn = document.getElementById('mongo-uri-use');
  var warn = document.getElementById('mongo-uri-warn');
  var publicHost = box.getAttribute('data-public-host');
  function dec(s) { try { return decodeURIComponent(s); } catch (e) { return s; } }
  // Avisos sobre la URI guardada: sin TLS o sin puerto (el Mongo del VPS no está en el 27017)
  function check(p) {
    if (!warn) return;
    var uri = uriIn.value.trim();
    var issues = [];
    if (p && p.scheme === 'mongodb') {
      if (!/[?&](tls|ssl)=true(&|$)/i.test(uri)) issues.push('no tiene <code>tls=true</code>: los datos viajarían sin cifrar');
      if (!/:\d+$/.test(p.host)) issues.push('no indica el puerto: se usaría el 27017');
      else if (publicHost && p.host !== publicHost) issues.push('el host no es <code>' + publicHost + '</code>');
      else if (/^\d+\.\d+\.\d+\.\d+:/.test(p.host)) issues.push('usa una IP: con TLS hace falta el dominio del certificado');
    }
    warn.innerHTML = issues.length ? 'La URI ' + issues.join('; ') + '.' : '';
    warn.hidden = !issues.length;
  }
  function parse(uri) {
    var m = /^(mongodb(?:\+srv)?):\/\/(?:([^:@\/]*)(?::([^@\/]*))?@)?([^\/?]+)/.exec(uri.trim());
    return m ? { scheme: m[1], user: m[2] ? dec(m[2]) : '', pass: m[3] ? dec(m[3]) : '', host: m[4] } : null;
  }
  var first = parse(uriIn.value);
  if (first && first.user === user && first.pass) passIn.value = first.pass;
  function refresh() {
    var db = dbIn.value.trim() || box.getAttribute('data-default-db');
    var pass = passIn.value;
    var p = parse(uriIn.value);
    scriptOut.textContent = 'use ' + db + '\ndb.createUser({\n  user: ' + JSON.stringify(user) + ',\n  pwd: '
      + (pass ? JSON.stringify(pass) : '"<CONTRASEÑA>"') + ',\n  roles: [{ role: "readWrite", db: ' + JSON.stringify(db) + ' }]\n})';
    var srv = !publicHost && p && p.scheme === 'mongodb+srv';
    var host = srv ? p.host : (publicHost || (p ? p.host : 'HOST'));
    // Atlas (+srv): los usuarios viven en admin (authSource por defecto) y TLS ya va por defecto
    uriOut.textContent = (srv ? 'mongodb+srv' : 'mongodb') + '://' + encodeURIComponent(user) + ':'
      + (pass ? encodeURIComponent(pass) : '<CONTRASEÑA>') + '@' + host + '/' + db
      + (srv ? '' : '?authSource=' + encodeURIComponent(db) + '&tls=true');
    if (useBtn) useBtn.disabled = !pass || (!p && !publicHost);
    check(p);
  }
  var gen = document.getElementById('mongo-pass-gen');
  if (gen) gen.addEventListener('click', function () {
    var b = new Uint8Array(18);
    crypto.getRandomValues(b);
    passIn.value = btoa(String.fromCharCode.apply(null, b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    refresh();
  });
  if (useBtn) useBtn.addEventListener('click', function () { uriIn.value = uriOut.textContent; refresh(); });
  [uriIn, dbIn, passIn].forEach(function (i) { i.addEventListener('input', refresh); });
  refresh();
})();
// Copiar al portapapeles: <button data-copy="#id">
document.querySelectorAll('[data-copy]').forEach(function (btn) {
  btn.addEventListener('click', function () {
    var el = document.querySelector(btn.getAttribute('data-copy'));
    if (!el) return;
    var value = el.value || el.textContent;
    var done = function () { var t = btn.textContent; btn.textContent = 'Copiado'; setTimeout(function () { btn.textContent = t; }, 1500); };
    if (el.select) el.select();
    if (navigator.clipboard) navigator.clipboard.writeText(value).then(done, function () { document.execCommand('copy'); done(); });
    else { document.execCommand('copy'); done(); }
  });
});
`
