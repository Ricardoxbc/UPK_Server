/** Hoja de estilos del panel (sin dependencias). Los colores van en los tokens de :root, claros y oscuros. */
export const STYLESHEET = String.raw`
:root{color-scheme:light;--bg:#f4f6fa;--surface:#fff;--surface2:#f7f9fc;--fg:#1a2130;--mut:#5b6679;--bd:#e3e7ee;--bd2:#cdd4df;
--pri:#3b5bdb;--pri-h:#3149c0;--pri-soft:#e9eefe;--on-pri:#fff;--track:#dfe6fb;--ok:#15803d;--ok-soft:#e6f6ec;--err:#c0262d;--err-soft:#fdecec;
--warn:#955005;--warn-soft:#fff3d6;--glb:#7c3aed;--glb-soft:#f3edff;--dot-ok:#22a35a;--dot-warn:#e59a0c;--dot-err:#dc3a41;--dot-off:#a7b0be;
--side:#151b2c;--side-fg:#c7cee0;--side-act:#2a3350;
--shadow:0 1px 2px rgba(16,24,40,.05),0 1px 3px rgba(16,24,40,.06);--radius:12px}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#0f131c;--surface:#171c28;--surface2:#1d2331;--fg:#e6e9f0;--mut:#a0a9ba;
--bd:#2a3142;--bd2:#3b445a;--pri:#8ea3ff;--pri-h:#a5b6ff;--pri-soft:#232c4a;--on-pri:#10152a;--track:#2a3352;--ok:#5fdc92;--ok-soft:#143021;--err:#fb8a8a;--err-soft:#3a1a1c;
--warn:#fbc34f;--warn-soft:#3a2c10;--glb:#c4a5ff;--glb-soft:#2d2245;--dot-ok:#3cc477;--dot-warn:#eeb032;--dot-err:#f0646a;--dot-off:#667085;
--side:#0b0e15;--side-fg:#aab3c7;--side-act:#1f2740;--shadow:0 1px 2px rgba(0,0,0,.4)}}
*{box-sizing:border-box}html,body{margin:0}[hidden]{display:none!important}
body{font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--fg);background:var(--bg)}
a{color:var(--pri);text-decoration:none}a:hover{text-decoration:underline}
:focus-visible{outline:2px solid var(--pri);outline-offset:2px}
svg.ico{width:1.15em;height:1.15em;flex:none;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;vertical-align:-.2em}

/* ---------- Estructura y menú ---------- */
.shell{display:flex;min-height:100vh}
aside.side{width:236px;flex:none;background:var(--side);color:var(--side-fg);display:flex;flex-direction:column;position:sticky;top:0;height:100vh}
.brand{display:flex;align-items:center;gap:10px;padding:18px 18px 12px;font-weight:650;font-size:15.5px}
.brand a{color:#fff;display:flex;align-items:center;gap:10px;flex:1}.brand a:hover{text-decoration:none}
.brand i{width:32px;height:32px;border-radius:9px;background:linear-gradient(135deg,#5b7cfa,#8b5cf6);display:grid;place-items:center;font-style:normal;font-size:12.5px;color:#fff}
.brand form{display:none}
.jump{padding:0 14px 8px;position:relative}.jump svg{position:absolute;left:24px;top:10px;opacity:.6}
.jump input{width:100%;background:var(--side-act);border-color:transparent;color:#fff;padding:7px 10px 7px 34px;font-size:14px}
.jump input::placeholder{color:var(--side-fg);opacity:.75}
aside nav{flex:1;overflow:auto;padding:2px 10px}
aside nav .group{font-size:12px;opacity:.6;padding:13px 10px 4px}
aside nav a{display:flex;align-items:center;gap:10px;color:var(--side-fg);padding:7px 10px;border-radius:8px;margin:1px 0}
aside nav a svg{opacity:.8}aside nav a span.label{flex:1}
aside nav a:hover{background:var(--side-act);text-decoration:none;color:#fff}
aside nav a.active{background:var(--side-act);color:#fff;font-weight:600}
aside nav .count{min-width:20px;padding:0 6px;border-radius:99px;background:#dc3a41;color:#fff;font-size:12px;font-weight:650;text-align:center;line-height:19px}
aside nav .count.warn{background:#f2b53a;color:#2b1c00}
.side-foot{padding:12px 16px;border-top:1px solid rgba(255,255,255,.08);display:flex;align-items:center;justify-content:space-between;gap:8px}
.side-foot span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.side-foot button,.brand button{background:transparent;color:var(--side-fg);border-color:rgba(255,255,255,.2)}
.content{flex:1;min-width:0}
main{padding:26px 32px 56px;max-width:1320px}
main.center{max-width:none;min-height:100vh;display:grid;place-items:center;padding:16px}

/* ---------- Textos y encabezados ---------- */
h1{font-size:24px;line-height:1.25;font-weight:680;margin:0;letter-spacing:-.015em}
h2{font-size:17px;font-weight:650;margin:30px 0 10px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
h3{font-size:15px;font-weight:650;margin:20px 0 8px}
p{margin:0 0 12px}
.head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px 20px;flex-wrap:wrap;margin:0 0 18px}
.head p{color:var(--mut);margin:4px 0 0;max-width:100ch}.head h1{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.crumbs{font-size:14px;color:var(--mut);margin:0 0 10px}
.muted{color:var(--mut)}.small{font-size:13px}.nowrap{white-space:nowrap}
code{background:var(--surface2);border:1px solid var(--bd);padding:1px 6px;border-radius:5px;font-size:.87em;word-break:break-all}
pre{white-space:pre-wrap;margin:0;word-break:break-word}
time{white-space:nowrap}
details.help{margin:0 0 16px;font-size:14px;color:var(--mut)}
details.help>summary{cursor:pointer;display:inline-flex;align-items:center;gap:6px;color:var(--pri);list-style:none;border-radius:6px}
details.help>summary::-webkit-details-marker{display:none}
details.help>div{margin-top:8px;padding:12px 16px;border-left:3px solid var(--track);background:var(--surface);border-radius:0 8px 8px 0;max-width:95ch}
details.help>div>:last-child{margin-bottom:0}
details.fold{border:1px solid var(--bd);border-radius:var(--radius);background:var(--surface);margin-bottom:14px;box-shadow:var(--shadow)}
details.fold>summary{cursor:pointer;padding:12px 16px;font-weight:600}details.fold>div{padding:4px 16px 16px}

/* ---------- Tablas ---------- */
table{border-collapse:separate;border-spacing:0;width:100%;margin-bottom:14px;background:var(--surface);border:1px solid var(--bd);border-radius:var(--radius);box-shadow:var(--shadow);font-size:14.5px}
th,td{border-bottom:1px solid var(--bd);padding:11px 14px;text-align:left;vertical-align:middle}
tbody tr:last-child td,tbody tr:last-child th{border-bottom:0}
tbody tr:hover td{background:var(--surface2)}
th{background:var(--surface2);font-weight:600;font-size:13px;color:var(--mut);white-space:nowrap}
thead tr:first-child th:first-child{border-top-left-radius:var(--radius)}thead tr:first-child th:last-child{border-top-right-radius:var(--radius)}
tbody tr:last-child td:first-child{border-bottom-left-radius:var(--radius)}tbody tr:last-child td:last-child{border-bottom-right-radius:var(--radius)}
td .muted{font-size:13.5px}td .sub{display:block;color:var(--mut);font-size:13.5px}
td .parts{max-width:340px}.parts>span{white-space:nowrap}.parts>span:not(:last-child)::after{content:"·";margin:0 1px 0 5px;color:var(--mut)}.parts .warn{color:var(--warn)}.parts .err{color:var(--err)}
tr.group td{background:var(--surface2)}tr.member td:first-child{padding-left:34px;box-shadow:inset 3px 0 0 var(--track)}
tr.day td{background:var(--surface2);font-weight:600;font-size:13.5px;padding:7px 14px;color:var(--mut)}
tr[data-href]{cursor:pointer}
td.num,th.num{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
td.end{text-align:right;white-space:nowrap}
td.empty{text-align:center;color:var(--mut);padding:26px 14px}

/* ---------- Formularios ---------- */
input,select,textarea,button,.btn{font:inherit;color:inherit;padding:7px 11px;border:1px solid var(--bd2);border-radius:8px;background:var(--surface);max-width:100%}
input:focus,select:focus,textarea:focus{outline:3px solid var(--pri-soft);outline-offset:0;border-color:var(--pri)}
input[type=checkbox],input[type=radio]{padding:0;width:16px;height:16px;vertical-align:-3px;accent-color:var(--pri)}
input[type=file]{padding:6px;background:var(--surface2)}
textarea{width:100%;resize:vertical}
button,.btn{cursor:pointer;font-weight:550;transition:background .15s,border-color .15s;display:inline-flex;align-items:center;gap:7px;justify-content:center;white-space:nowrap}
button:hover,.btn:hover{border-color:var(--mut);text-decoration:none}.btn{color:var(--fg)}
button.primary,.btn.primary{background:var(--pri);color:var(--on-pri);border-color:var(--pri)}button.primary:hover,.btn.primary:hover{background:var(--pri-h)}
button.danger{color:var(--err);border-color:color-mix(in srgb,var(--err) 40%,var(--bd2))}button.danger:hover{background:var(--err-soft)}
button:disabled{opacity:.55;cursor:not-allowed}button[aria-busy=true]{opacity:.6;cursor:progress}
form.inline{display:inline}
form.grid{display:grid;grid-template-columns:190px 1fr;gap:14px 18px;max-width:940px;align-items:start}
form.grid>label{padding-top:8px;color:var(--mut);font-weight:550}
form.stack{display:grid;gap:14px}form.stack .field{display:grid;gap:5px}form.stack .field>label{font-weight:550;color:var(--mut);font-size:14px}
.option{display:flex;gap:11px;padding:10px 12px;border:1px solid var(--bd);border-radius:10px;cursor:pointer;align-items:flex-start}
.option:hover{background:var(--surface2)}.option input{margin-top:3px;flex:none}.option b{font-weight:600;display:block;color:var(--fg);font-size:15px}.option span{color:var(--mut);font-size:13.5px}
.option:has(input:checked){border-color:color-mix(in srgb,var(--pri) 45%,var(--bd));background:color-mix(in srgb,var(--pri-soft) 45%,var(--surface))}
dl.facts{display:grid;grid-template-columns:200px 1fr;gap:9px 16px;margin:12px 0}dl.facts dt{color:var(--mut);font-weight:550}dl.facts dd{margin:0;min-width:0}

/* ---------- Avisos y etiquetas ---------- */
.msg{padding:11px 15px;border-radius:10px;margin-bottom:16px;border:1px solid transparent}
.msg.ok{background:var(--ok-soft);color:var(--ok);border-color:color-mix(in srgb,var(--ok) 25%,transparent)}
.msg.err{background:var(--err-soft);color:var(--err);border-color:color-mix(in srgb,var(--err) 25%,transparent)}
.msg.warn{background:var(--warn-soft);color:var(--warn);border-color:color-mix(in srgb,var(--warn) 25%,transparent)}
.msg ul{margin:4px 0 0;padding-left:20px}
.tag{display:inline-block;padding:1px 9px;border-radius:999px;font-size:13px;font-weight:550;border:1px solid var(--bd);background:var(--surface2);color:var(--mut);margin:1px 3px 1px 0;white-space:nowrap}
.tag.published,.tag.updated,.tag.running,.tag.current,.tag.ok{background:var(--ok-soft);color:var(--ok);border-color:transparent}
.tag.retired,.tag.failed,.tag.reverted,.tag.inactive,.tag.expired{background:var(--err-soft);color:var(--err);border-color:transparent}
.tag.mandatory,.tag.cancelled,.tag.custom,.tag.paused{background:var(--warn-soft);color:var(--warn);border-color:transparent}
.tag.global{background:var(--glb-soft);color:var(--glb);border-color:transparent}
.state{display:inline-flex;align-items:center;gap:8px}.state::before{content:"";width:9px;height:9px;border-radius:99px;background:var(--dot-off);flex:none}
.state.ok::before{background:var(--dot-ok)}.state.warn::before{background:var(--dot-warn)}.state.err::before{background:var(--dot-err)}
a.plain{color:inherit}
.state.err{color:var(--err);font-weight:600}.state.warn{color:var(--warn);font-weight:600}.state.off{color:var(--mut)}
.actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}td>.actions{flex-wrap:nowrap}.between{justify-content:space-between}
.box{border:1px solid var(--bd);border-radius:var(--radius);padding:18px;background:var(--surface);box-shadow:var(--shadow);margin-bottom:14px}
.box>:last-child{margin-bottom:0}.box>h2:first-child,.box>h3:first-child{margin-top:0}
.cols{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:18px;align-items:start}.cols>*{min-width:0}
.cols.wide{grid-template-columns:minmax(0,1.6fr) minmax(0,1fr)}.cols h2:first-child{margin-top:0}

/* ---------- Identidad del cliente ---------- */
.who{display:flex;align-items:center;gap:11px;min-width:0}.who>div{min-width:0}
.who b,.who a.name{font-weight:620;color:var(--fg);display:block}.who small{color:var(--mut);font-size:13.5px;overflow-wrap:anywhere}
.avatar{width:34px;height:34px;border-radius:9px;display:grid;place-items:center;font-weight:650;font-size:13px;flex:none;background:var(--pri-soft);color:var(--pri)}
.avatar.big{width:46px;height:46px;border-radius:12px;font-size:17px}.avatar.owner{background:var(--glb-soft);color:var(--glb)}
.svc{display:inline-flex;gap:5px}.svc a,.svc span{width:28px;height:28px;border-radius:8px;display:grid;place-items:center;border:1px solid var(--bd);color:var(--dot-off)}
.svc .on{background:var(--pri-soft);color:var(--pri);border-color:transparent}.svc .bad{background:var(--err-soft);color:var(--err);border-color:transparent}

/* ---------- Cifras, medidores y barras ---------- */
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:14px;margin-bottom:20px}
.stat{background:var(--surface);border:1px solid var(--bd);border-radius:var(--radius);padding:15px 17px;box-shadow:var(--shadow);color:var(--fg);display:block;min-width:0}
a.stat:hover{text-decoration:none;border-color:var(--pri)}
.stat .t{color:var(--mut);font-size:14px;display:flex;align-items:center;gap:7px}.stat b{display:block;font-size:25px;line-height:1.25;font-weight:680;margin:3px 0 2px;letter-spacing:-.01em;overflow-wrap:anywhere}
.stat b small{font-size:15px;font-weight:550;color:var(--mut);letter-spacing:0}
.stat .h{color:var(--mut);font-size:13.5px}.stat.err b{color:var(--err)}.stat.warn b{color:var(--warn)}.stat.text b{font-size:19px}
.meter{height:8px;border-radius:99px;background:var(--track);overflow:hidden;min-width:70px}.stat .meter{margin:9px 0 5px}
.meter i{display:block;height:100%;background:var(--pri);border-radius:99px}
.meter.warn{background:var(--warn-soft)}.meter.warn i{background:var(--dot-warn)}.meter.err{background:var(--err-soft)}.meter.err i{background:var(--dot-err)}
.metercell{display:grid;gap:5px;min-width:130px}
.bars{display:grid;grid-template-columns:max-content minmax(80px,1fr) max-content;gap:10px 14px;align-items:center;margin:4px 0}
.bars .lbl{max-width:230px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.bars .bar{height:16px;display:flex}
.bars .bar i{display:block;background:var(--pri);border-radius:0 4px 4px 0;min-width:2px}.bars .bar i.dim{background:var(--dot-off)}
.bars .val{font-variant-numeric:tabular-nums;font-weight:600;text-align:right}
.columns{display:flex;align-items:flex-end;gap:2px;height:150px;border-bottom:1px solid var(--bd2);padding-top:22px}
.columns .col{flex:1;height:100%;display:flex;align-items:flex-end;justify-content:center;position:relative;min-width:0;border-radius:4px 4px 0 0}
.columns .col:hover,.columns .col:focus-visible{background:var(--surface2)}
.columns .col i{display:block;width:100%;max-width:24px;background:var(--pri);border-radius:4px 4px 0 0}
.columns .col em{position:absolute;font-style:normal;font-size:12.5px;font-weight:600;white-space:nowrap;transform:translateY(-3px)}
.axis{display:flex;justify-content:space-between;color:var(--mut);font-size:12.5px;padding-top:5px}
[data-tip]{position:relative}
[data-tip]:hover::after,[data-tip]:focus-visible::after{content:attr(data-tip);position:absolute;bottom:calc(100% + 6px);left:50%;transform:translateX(-50%);background:var(--fg);color:var(--bg);padding:4px 9px;border-radius:7px;font-size:12.5px;font-weight:500;white-space:nowrap;z-index:20;pointer-events:none}
.columns .col:first-child::after,.columns .col:nth-child(2)::after{left:0;transform:none}.columns .col:last-child::after,.columns .col:nth-last-child(2)::after{left:auto;right:0;transform:none}

/* ---------- Atención e historial ---------- */
.issues{list-style:none;margin:0 0 14px;padding:0;border:1px solid var(--bd);border-radius:var(--radius);background:var(--surface);box-shadow:var(--shadow)}
.issues li{display:flex;gap:13px;align-items:center;padding:12px 16px;border-bottom:1px solid var(--bd)}.issues li:last-child{border-bottom:0}
.issues .mark{width:32px;height:32px;border-radius:99px;display:grid;place-items:center;flex:none;background:var(--warn-soft);color:var(--warn)}
.issues .err .mark{background:var(--err-soft);color:var(--err)}.issues .txt{flex:1;min-width:0}.issues .txt b{font-weight:620}
.issues .txt div{color:var(--mut);font-size:14px;overflow-wrap:anywhere}
.allgood{display:flex;gap:13px;align-items:center}.allgood .mark{width:36px;height:36px;border-radius:99px;display:grid;place-items:center;background:var(--ok-soft);color:var(--ok);flex:none}
.feed{list-style:none;margin:0;padding:0}.feed li{display:flex;gap:12px;justify-content:space-between;padding:9px 0;border-bottom:1px solid var(--bd)}.feed li:last-child{border:0;padding-bottom:0}
.feed div{min-width:0}.feed .muted{font-size:13.5px;overflow-wrap:anywhere}
.banner{display:flex;gap:14px;align-items:center;padding:16px 18px;border-radius:var(--radius);border:1px solid var(--bd);background:var(--surface);margin-bottom:14px;box-shadow:var(--shadow)}
.banner .mark{width:42px;height:42px;border-radius:99px;display:grid;place-items:center;flex:none;font-size:18px;background:var(--surface2);color:var(--mut)}
.banner b{font-size:17px;font-weight:660}.banner>div{min-width:0;overflow-wrap:anywhere}.banner p{margin:1px 0 0;color:var(--mut)}
.banner.ok .mark{background:var(--ok-soft);color:var(--ok)}.banner.warn .mark{background:var(--warn-soft);color:var(--warn)}.banner.err .mark{background:var(--err-soft);color:var(--err)}
.banner.err{border-color:color-mix(in srgb,var(--err) 40%,var(--bd))}.banner.warn{border-color:color-mix(in srgb,var(--warn) 35%,var(--bd))}

/* ---------- Pestañas, buscador y filtros ---------- */
.ctabs{display:flex;gap:4px;border-bottom:1px solid var(--bd2);margin:0 0 20px;overflow-x:auto;overflow-y:hidden}
.ctabs a{display:flex;align-items:center;gap:7px;padding:9px 13px;color:var(--mut);border-bottom:3px solid transparent;margin-bottom:-1px;white-space:nowrap;font-weight:550}
.ctabs a:hover{color:var(--fg);text-decoration:none}.ctabs a.active{color:var(--pri);border-color:var(--pri)}
.ctabs a .d{width:8px;height:8px;border-radius:9px;background:var(--dot-err)}.ctabs a .d.warn{background:var(--dot-warn)}
.tabs{display:none;gap:3px;padding:4px;background:color-mix(in srgb,var(--bd) 65%,var(--bg));border-radius:11px;margin:0 0 18px;width:max-content;max-width:100%;overflow-x:auto}
html.js .tabs{display:flex}
.tabs a{padding:6px 14px;border-radius:8px;color:var(--mut);font-weight:550;white-space:nowrap}.tabs a:hover{text-decoration:none;color:var(--fg)}
.tabs a.active{background:var(--surface);color:var(--fg);box-shadow:var(--shadow)}
html.js [data-tab-panel]:not(.active){display:none}
[data-tab-panel]>h2:first-child{margin-top:0}
.toolbar{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:14px}
.search{position:relative;flex:0 1 300px}.search svg{position:absolute;left:11px;top:11px;color:var(--mut)}.search input{width:100%;padding-left:35px}
.chip{display:inline-flex;gap:7px;align-items:center;padding:6px 13px;border-radius:99px;border:1px solid var(--bd2);background:var(--surface);color:var(--fg);font-weight:550;font-size:14px}
.chip:hover{text-decoration:none;border-color:var(--mut)}.chip.active{background:var(--pri-soft);border-color:var(--pri);color:var(--pri)}
.chip .n{color:var(--mut);font-variant-numeric:tabular-nums}.chip.active .n{color:inherit}
html:not(.js) .js-only{display:none!important}
.picker{border:1px solid var(--bd);border-radius:var(--radius);background:var(--surface);max-height:360px;overflow:auto}
.picker table{margin:0;border:0;box-shadow:none;border-radius:0}.picker label{display:block;cursor:pointer}
.picker thead th{position:sticky;top:0;z-index:1;border-radius:0!important}

.upload-progress{grid-column:1/-1;border:1px solid var(--bd);border-radius:8px;padding:12px 14px;background:var(--surface2)}
.upload-progress .bar{height:8px;border-radius:99px;background:var(--track);overflow:hidden;margin-top:8px}
.upload-progress .bar i{display:block;height:100%;width:0;background:var(--pri);transition:width .2s}
.upload-progress.indeterminate .bar i{width:35%;animation:slide 1.1s infinite ease-in-out}
@keyframes slide{0%{transform:translateX(-100%)}100%{transform:translateX(300%)}}
.copy{display:flex;gap:8px}.copy input{flex:1;font-family:ui-monospace,Consolas,monospace;font-size:13px;min-width:0}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}

/* ---------- Tableta y teléfono ---------- */
@media (max-width:1080px){.cols,.cols.wide{grid-template-columns:minmax(0,1fr)}}
@media (max-width:860px){
.shell{flex-direction:column}
aside.side{width:auto;height:auto;position:static}
.brand{padding:12px 16px 8px}.brand form{display:block}
.jump{padding:0 16px 8px}.jump svg{left:27px}
aside nav{display:flex;overflow-x:auto;padding:0 10px 8px;gap:2px}
aside nav .group{display:none}aside nav a{white-space:nowrap}aside nav,.ctabs,.tabs{scrollbar-width:none}
.side-foot{display:none}
main{padding:18px 16px 40px}
form.grid{grid-template-columns:minmax(0,1fr);gap:8px}form.grid>label{padding-top:6px}
dl.facts{grid-template-columns:1fr;gap:2px}dl.facts dd{margin-bottom:8px}
.stats{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.stat{padding:12px 13px}.stat b{font-size:21px}
.search{flex:1 1 100%}
table{display:block;overflow-x:auto}
/* Con data-label (lo pone panel.js) cada fila pasa a ser una tarjeta */
html.js table.stack{border:0;background:none;box-shadow:none;overflow:visible}
html.js table.stack thead{display:none}
html.js table.stack tbody{display:grid;grid-template-columns:minmax(0,1fr);gap:10px}
html.js table.stack tr{display:block;background:var(--surface);border:1px solid var(--bd);border-radius:var(--radius);padding:8px 14px;box-shadow:var(--shadow)}
html.js table.stack tr:hover td{background:none}
html.js table.stack td{display:flow-root;border:0;padding:6px 0;text-align:right;white-space:normal;overflow-wrap:anywhere}
html.js table.stack td::before{content:attr(data-label);color:var(--mut);font-size:13.5px;float:left;margin-right:14px}
html.js table.stack td>.actions{justify-content:flex-end;flex-wrap:wrap}html.js table.stack td>.metercell{width:55%;margin-left:auto}
html.js table.stack td:first-child,html.js table.stack td[colspan]{display:block;text-align:left;padding-left:0;box-shadow:none}
html.js table.stack td:first-child::before,html.js table.stack td[colspan]::before,html.js table.stack td[data-label=""]::before{display:none}
html.js table.stack tr.group,html.js table.stack tr.day{background:none;border:0;box-shadow:none;padding:4px 2px}html.js table.stack tr.group td,html.js table.stack tr.day td{background:none}
html.js table.stack tr.member{margin-left:12px}
.issues li{flex-wrap:wrap}.issues .txt{flex:1 1 200px}
.bars .lbl{max-width:130px}
}
`
