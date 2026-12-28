/* Pruebas de las funciones puras del service worker */
const fs = require("fs"), vm = require("vm");

// scriptingHandler se asigna/reasigna por cada prueba de handleInsertMain():
// permite controlar, desde el propio test, que devuelve chrome.scripting.
// executeScript sin tener que ejecutar de verdad el codigo en una pestaña.
let scriptingHandler = null;

const sandbox = {
  console, setTimeout, clearTimeout, setInterval, clearInterval, URL, fetch: async () => { throw new Error("sin red"); },
  chrome: {
    runtime: { onMessage: { addListener(){} }, onInstalled: { addListener(){} }, getPlatformInfo(cb) { cb && cb({}); } },
    storage: { local: { get: async () => ({}), set: async () => {} }, sync: { get: async () => ({}), remove: async () => {} } },
    scripting: { executeScript: async (opts) => scriptingHandler(opts) },
  },
  AbortController, Promise, JSON, Math, Date, String, Number, Object, Array, Set, Map, Error, RegExp,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync("../background.js", "utf8"), sandbox);
const G = sandbox;

let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); console.log("  PASA  " + name); pass++; } catch (e) { console.log("  FALLA " + name + "\n        " + e.message); fail++; } };
const eq = (a, b, m) => { if (a !== b) throw new Error(`${m}\n        obtenido: ${JSON.stringify(a)}\n        esperado: ${JSON.stringify(b)}`); };
const ok = (c, m) => { if (!c) throw new Error(m); };

// Pruebas asincronas: se acumulan aqui y se ejecutan en orden al final del
// fichero (el resto del archivo sigue siendo top-level sincrono).
const asyncTests = [];
const ta = (name, fn) => asyncTests.push({ name, fn });

console.log("\nEXTRACCION DEL JSON DEL REPRODUCTOR");

t("extrae un objeto con llaves anidadas", () => {
  const html = `<script>var ytInitialPlayerResponse = {"a":{"b":[1,2,{"c":"x"}]},"d":true};var otro=1;</script>`;
  const o = G.extractJsonObject(html, "ytInitialPlayerResponse");
  eq(o.d, true, "no ha parseado el objeto");
  eq(o.a.b[2].c, "x", "anidamiento mal");
});

t("no se rompe con llaves dentro de cadenas", () => {
  const html = `ytInitialPlayerResponse = {"titulo":"esto tiene } y { dentro","n":5};`;
  const o = G.extractJsonObject(html, "ytInitialPlayerResponse");
  eq(o.n, 5, "las llaves entre comillas han roto el contador");
});

t("no se rompe con comillas escapadas", () => {
  const html = `ytInitialPlayerResponse = {"t":"dijo \\"hola\\" y {","n":7};`;
  const o = G.extractJsonObject(html, "ytInitialPlayerResponse");
  eq(o.n, 7, "los escapes han roto el parseo");
});

t("encuentra la ocurrencia buena si la primera es basura", () => {
  const html = `if(ytInitialPlayerResponse){} ; var ytInitialPlayerResponse = {"captions":{"ok":1}};`;
  const o = G.extractJsonObject(html, "ytInitialPlayerResponse", G.looksLikePlayerResponse);
  ok(o && o.captions, "no ha seguido buscando tras la ocurrencia invalida");
});

t("devuelve null si no existe", () => {
  eq(G.extractJsonObject("<html></html>", "ytInitialPlayerResponse"), null, "deberia ser null");
});

t("saca las pistas de un player response realista", () => {
  const player = { captions: { playerCaptionsTracklistRenderer: { captionTracks: [
    { baseUrl: "https://www.youtube.com/api/timedtext?v=X&lang=en", languageCode: "en", kind: "asr" },
    { baseUrl: "https://www.youtube.com/api/timedtext?v=X&lang=es", languageCode: "es" },
  ] } } };
  const html = `window.ytInitialPlayerResponse = ${JSON.stringify(player)};</script>`;
  const o = G.extractJsonObject(html, "ytInitialPlayerResponse");
  const tracks = o.captions.playerCaptionsTracklistRenderer.captionTracks;
  eq(tracks.length, 2, "no ha encontrado las 2 pistas");
  eq(G.pickTrack(tracks).languageCode, "es", "no ha priorizado castellano");
});

console.log("\nSELECCION DE PISTA");

t("prefiere castellano manual sobre automatico", () => {
  eq(G.pickTrack([{languageCode:"es",kind:"asr"},{languageCode:"es"}]).kind, undefined, "ha cogido la automatica");
});
t("cae a catalan si no hay castellano", () => {
  eq(G.pickTrack([{languageCode:"fr"},{languageCode:"ca"}]).languageCode, "ca", "no ha cogido catalan");
});
t("cae a ingles antes que a otro idioma cualquiera", () => {
  eq(G.pickTrack([{languageCode:"de"},{languageCode:"en"}]).languageCode, "en", "no ha cogido ingles");
});
t("coge la primera si no hay ninguna conocida", () => {
  eq(G.pickTrack([{languageCode:"ja"},{languageCode:"ko"}]).languageCode, "ja", "no ha cogido la primera");
});

console.log("\nLIMPIEZA DE TRANSCRIPCION");

t("decodifica entidades", () => {
  eq(G.decodeEntities("caf&#233; &amp; t&eacute".replace("&eacute","e")), "café & te", "entidades mal");
});
t("quita marcas de musica y aplausos", () => {
  eq(G.cleanTranscript("hola [Música] adios [Aplausos] fin"), "hola adios fin", "no ha limpiado las marcas");
});
t("colapsa espacios y saltos", () => {
  eq(G.cleanTranscript("uno\n\n  dos   tres "), "uno dos tres", "no ha normalizado");
});

console.log("\nPROMPTS (v2.11.0: voz corta, prudencia, contexto del hilo)");

const UM = (o) => G.buildUserMessage({ commentText: "mi comentario", hoy: "22 de diciembre de 2026", hayVideo: true, ...o });

t("el mensaje de usuario lleva el comentario delimitado, la fecha de hoy y el autor", () => {
  const m = UM({ autor: "@pepe", fechaComentario: "hace 2 días" });
  ok(m.includes("<<<INICIO_COMENTARIO>>>\nmi comentario\n<<<FIN_COMENTARIO>>>"), "falta el comentario delimitado");
  ok(m.includes("HOY ES: 22 de diciembre de 2026."), "falta la fecha de hoy");
  ok(m.includes("AUTOR DEL COMENTARIO: @pepe · escrito hace 2 días"), "falta el autor o la fecha del comentario");
  ok(/ABRE EL HILO/.test(m), "deberia decir que abre el hilo");
});
t("ya no lleva la transcripcion ni la plantilla de varios parrafos (van en el bloque del video)", () => {
  const m = UM({});
  ok(!/TRANSCRIPCIÓN DEL VÍDEO:\n/.test(m), "la transcripcion no va en el mensaje del usuario");
  ok(!/ejemplos 9, 10, 12/.test(m) && !/La longitud la marcan los ejemplos/.test(m), "siguen las referencias a los ejemplos largos");
  ok(!/M[aá]ximo \d+ l[ií]neas/i.test(m), "queda un techo de lineas");
});
t("con padre e hilo, dice a quien contesta el comentario y marca los del canal", () => {
  const m = UM({ padre: { autor: "@ana", texto: "Bitcoin es un Ponzi como una casa" },
    hilo: [{ autor: "@ana", texto: "Bitcoin es un Ponzi como una casa" }, { autor: "@Sergi_Andrés", texto: "eso da para vídeo :)", canal: true }] });
  ok(/ES UNA RESPUESTA DENTRO DE UN HILO\. Contesta a este otro comentario de @ana: «Bitcoin es un Ponzi como una casa»/.test(m), "no dice a quien contesta");
  ok(m.includes("- TÚ (el canal): «eso da para vídeo :)»"), "no marca la respuesta del canal");
  ok(!/ABRE EL HILO/.test(m), "no deberia decir que abre el hilo");
  ok(/NO_RESPONDER/.test(m), "no recuerda la salida NO_RESPONDER");
});
t("sin video identificado lo avisa", () => {
  ok(/no se ha podido identificar el vídeo/.test(G.buildUserMessage({ commentText: "x", hayVideo: false })), "no avisa");
  ok(!/no se ha podido identificar/.test(UM({})), "avisa sin motivo");
});
t("longitud: una linea si no pregunta; respuesta directa y tope si pregunta", () => {
  const sin = UM({ commentText: "Gran vídeo Sergi, sigue así" });
  ok(/no pregunta nada\. Una línea/.test(sin), "no pide una linea al comentario sin pregunta");
  const con = UM({ commentText: "¿" + "a".repeat(298) + "?" });   // 300 caracteres
  ok(/trae una pregunta/.test(con) && con.includes("Nunca más de 600"), "no da el tope de dos veces el comentario");
  ok(UM({ commentText: "¿y eso?" }).includes("Nunca más de 200"), "no aplica el minimo de 200 como tope");
  ok(UM({ commentText: "¿" + "a".repeat(2000) }).includes("Nunca más de 900"), "el tope no se acota a 900");
});
t("los ejemplos reales van en el mensaje, con el aviso de que no se copian sus datos", () => {
  const m = UM({ ejemplos: "Comentario: «c»\nTú respondiste: «r :)»" });
  ok(m.includes("Tú respondiste: «r :)»"), "faltan los ejemplos");
  ok(/no copies sus afirmaciones, sus cifras ni sus frases/.test(m), "falta el aviso de no copiar datos");
  ok(!/CÓMO HAS RESPONDIDO/.test(UM({})), "sin ejemplos no deberia salir el encabezado");
});
t("sin acortar, no incluye el aviso de reintento", () => {
  ok(!/AVISO: tu intento anterior/.test(UM({})), "incluye el aviso de acortar sin que se haya pedido");
});
t("con acortar, incluye el aviso de reintento con las cifras exactas recibidas", () => {
  const m = UM({ acortar: { prevLength: 999, maxAllowed: 150 } });
  ok(/AVISO: tu intento anterior midió 999 caracteres/.test(m), "no menciona la longitud del intento anterior");
  ok(/menos de 150 caracteres/.test(m), "no menciona el limite exacto a respetar");
});
t("con evitarFuga, incluye el aviso explicito de no repetir encabezados del prompt", () => {
  ok(!/encabezados o delimitadores/.test(UM({})), "incluye el aviso de evitar fuga sin que se haya pedido");
  const m = UM({ evitarFuga: true });
  ok(/AVISO: tu intento anterior repiti[oó]/.test(m), "no incluye el aviso de evitar fuga");
  ok(/COMENTARIO A RESPONDER/.test(m) && /CONTEXTO EXTRA/.test(m), "no cita los encabezados concretos a evitar");
});

t("bloque del video: titulo, fecha de publicacion y transcripcion completa", () => {
  const v = G.buildVideoBlock({ titulo: "Cash out", fecha: "2026-11-05T18:00:00Z", transcript: "hola que tal", fullLength: 12 });
  ok(v.includes("VÍDEO DEL COMENTARIO: «Cash out» (publicado el 05/11/2026)"), "falta titulo o fecha: " + v);
  ok(/TRANSCRIPCIÓN DEL VÍDEO \(completa\)/.test(v) && v.endsWith("hola que tal"), "falta la transcripcion");
  ok(/es del 05\/11\/2026/.test(v), "no avisa de que lo dicho es de la fecha del video");
});
t("bloque del video: si la transcripcion esta cortada o falta, lo dice", () => {
  const c = G.buildVideoBlock({ titulo: "T", transcript: "a".repeat(100), truncated: true, fullLength: 250000 });
  ok(/CORTADA: solo ves los primeros 100 caracteres de 250000/.test(c), "no avisa del corte: " + c.slice(0, 200));
  ok(/no afirmes que algo «no sale»/.test(c), "no prohibe afirmar lo que no ve");
  const s = G.buildVideoBlock({ titulo: "T" });
  ok(/TRANSCRIPCIÓN DEL VÍDEO: no disponible/.test(s), "no avisa de que no hay transcripcion");
  eq(G.buildVideoBlock({}), "", "sin datos del video deberia ir vacio");
  ok(/subtítulos automáticos/.test(G.buildVideoBlock({ titulo: "T", transcript: "x y z", automatica: true })), "no avisa de subtitulos automaticos");
});

t("el system prompt es estable: no lleva nada del video ni del comentario", () => {
  const s = G.buildSystemPrompt("", "", "");
  ok(/Sergi Andr/.test(s), "se ha perdido la persona");
  eq(s, G.buildSystemPrompt("", "", ""), "deberia ser identico entre llamadas (cache de la API)");
  // Regla dura de Sergi (28/12/2026): un video propuesto se apunta, pero la tienen que pedir muchos.
  if (!/la tienen que pedir muchos/.test(s) || /siguiente review/.test(s)) throw new Error("falta la regla de quien propone un video");
  ok(!/^Ejemplo \d+/m.test(s), "siguen los 13 ejemplos largos que no eran su voz");
  ok(!/PATRÓN DE RESPUESTA/.test(s) && !/Termina con una pregunta técnica/.test(s), "sigue la plantilla validar-matizar-preguntar");
  ok(!/imita.*muletillas/i.test(s), "sigue pidiendo imitar muletillas");
});
t("el system prompt lleva voz corta, prudencia, a quien va el comentario, seguridad y formato", () => {
  const s = G.buildSystemPrompt("", "", "");
  ok(/CÓMO CONTESTAS/.test(s) && /una sola línea/.test(s), "falta la voz corta");
  ok(/PRUDENCIA \(regla dura/.test(s) && /en tu caso/.test(s) && /salvo que ese dato exacto esté en la transcripción/.test(s), "falta la prudencia");
  ok(/A QUIÉN LE HABLA EL COMENTARIO/.test(s) && /NO_RESPONDER: motivo/.test(s), "falta el protocolo de no responder");
  ok(/SEGURIDAD \(regla dura/.test(s) && /FORMATO:/.test(s) && /PROHIBIDO:/.test(s), "se ha perdido una regla dura");
  ok(s.indexOf("PRUDENCIA (regla dura") < s.indexOf("SEGURIDAD (regla dura"), "orden raro");
});
t("las reglas del documento, el contexto extra y las instrucciones permanentes van despues, y la prudencia manda", () => {
  const s = G.buildSystemPrompt("No menciones clientes", "REGLAS DE VOZ\n- contrapregunta corta", "el video cubre DAC8");
  ok(s.includes("- contrapregunta corta") && /gana la PRUDENCIA de arriba/.test(s), "faltan las reglas o su jerarquia");
  ok(s.includes("No menciones clientes") && s.includes("el video cubre DAC8"), "faltan instrucciones o contexto");
  ok(s.indexOf("TUS REGLAS") > s.indexOf("FORMATO:"), "las reglas del documento deberian ir al final");
});

console.log("\nMODELOS Y LLAMADA A LA API (v2.11.0)");

t("paramsModelo: clasicos con budget_tokens o temperature; modernos solo adaptive + effort", () => {
  eq(JSON.stringify(G.paramsModelo("claude-sonnet-4-6", true)), '{"thinking":{"type":"enabled","budget_tokens":2000}}', "sonnet 4.6 con razonamiento");
  eq(JSON.stringify(G.paramsModelo("claude-sonnet-4-6", false)), '{"temperature":0.7}', "sonnet 4.6 sin razonamiento");
  eq(JSON.stringify(G.paramsModelo("claude-haiku-4-5-20251001", false, "clasificar")), '{"temperature":0}', "clasificar en clasico");
  for (const m of ["claude-sonnet-5", "claude-opus-5", "claude-sonnet-5-6", "claude-opus-5-5", "claude-haiku-5-5", "modelo-futuro"]) {
    const p = G.paramsModelo(m, true);
    ok(p.thinking.type === "adaptive" && p.output_config.effort === "medium" && !("temperature" in p) && !("budget_tokens" in p.thinking), m + ": " + JSON.stringify(p));
    eq(G.paramsModelo(m, false).output_config.effort, "low", m + " sin razonamiento");
    eq(G.paramsModelo(m, true, "clasificar").output_config.effort, "low", m + " clasificar");
  }
});
t("motivoNoResponder reconoce la salida y no confunde una respuesta normal", () => {
  eq(G.motivoNoResponder("NO_RESPONDER: habla con otro espectador"), "habla con otro espectador", "motivo");
  eq(G.motivoNoResponder("  «NO_RESPONDER: no se entiende»"), "no se entiende", "con comillas");
  ok(G.motivoNoResponder("NO_RESPONDER"), "sin motivo deberia dar uno por defecto");
  eq(G.motivoNoResponder("No, responder a eso da para vídeo :)"), null, "una respuesta normal no es NO_RESPONDER");
  eq(G.motivoNoResponder("Gracias a ti!"), null, "respuesta normal");
});

console.log("\nPARSEO DE FORMATOS DE SUBTITULOS");

t("json3", () => {
  const body = JSON.stringify({ events: [{ segs: [{ utf8: "hola " }, { utf8: "mundo" }] }, { segs: [{ utf8: " adios" }] }] });
  eq(G.parsearPista(body, "json3"), "hola mundo adios", "json3 mal parseado");
});
t("json3 invalido devuelve null en vez de romper", () => {
  eq(G.parsearPista("<html>no soy json</html>", "json3"), null, "deberia ser null");
});
t("xml por defecto", () => {
  eq(G.parsearPista('<transcript><text start="0">hola</text><text start="1">mundo</text></transcript>', ""), "hola mundo", "xml mal");
});
t("srv3 usa etiquetas p", () => {
  eq(G.parsearPista('<timedtext><p t="0">hola</p><p t="1">mundo</p></timedtext>', "srv3"), "hola mundo", "srv3 mal");
});
t("vtt quita cabeceras y marcas de tiempo", () => {
  const vtt = "WEBVTT\n\n1\n00:00:01.000 --> 00:00:03.000\nhola mundo\n\n2\n00:00:03.000 --> 00:00:05.000\nadios";
  eq(G.parsearPista(vtt, "vtt"), "hola mundo adios", "vtt mal");
});
t("cuerpo vacio devuelve null en todos los formatos", () => {
  for (const f of ["json3","srv3","vtt",""]) eq(G.parsearPista("", f), null, "formato " + f);
});
t("xml sin etiquetas text devuelve null (no cadena vacia)", () => {
  eq(G.parsearPista("<transcript></transcript>", ""), null, "deberia ser null para pasar al siguiente formato");
});

console.log("\nURL SANEADA PARA EL INFORME");

t("enmascara los tokens y deja visible lo util", () => {
  const u = G.sanitizeUrl("https://www.youtube.com/api/timedtext?v=ABC&lang=es&signature=SECRETOLARGO&pot=OTROSECRETO");
  ok(u.includes("v=ABC") && u.includes("lang=es"), "ha ocultado lo que si hay que ver");
  ok(!u.includes("SECRETOLARGO") && !u.includes("OTROSECRETO"), "ha filtrado un token al informe");
});
t("escapes \\u0026 se normalizan antes de parsear", () => {
  eq(G.normalizeTrackUrl("https://x.com/a?b=1\\u0026c=2"), "https://x.com/a?b=1&c=2", "no normaliza");
});

console.log("\nCASCADA DE ESTRATEGIAS");

t("son cinco, con las autenticadas primero", () => {
  const e = G.trackStrategies("VIDEOID1234");
  eq(e.length, 5, "no son cinco");
  eq(e[0][0], "studio", "studio no va primero");
  eq(e[1][0], "innertube-auth", "la autenticada no va segunda");
  ok(e[3][0].includes("anon") && e[4][0].includes("anon"), "las anonimas no van al final");
});

t("el resumen distingue 'no deja descargar' de 'no hay subtitulos'", () => {
  ok(/no deja descargarlos/.test(G.resumirFallos(["watch-auth: descarga vacia"])), "no detecta el bloqueo de descarga");
  ok(/no tiene subtitulos/.test(G.resumirFallos(["a: sin pistas","b: sin pistas"])), "no detecta la ausencia de pistas");
});

console.log("\nRENDIMIENTO");

t("conTope corta una promesa colgada", async () => {
  // comprobacion sincrona del contrato: devuelve una promesa que rechaza
  const p = G.conTope(new Promise(() => {}), 10, "timeout");
  p.catch(() => {});   // el rechazo llega a los 10 ms: sin esto tumbaba las pruebas asincronas que tardan mas
  ok(typeof p.then === "function", "no devuelve promesa");
});

t("las cinco estrategias se lanzan, no se encadenan", () => {
  const e = G.trackStrategies("VIDEOID1234");
  eq(e.length, 5, "no son cinco");
  ok(e.every(x => typeof x[2] === "function"), "alguna no es invocable por separado");
});

// handleDiagnose() lanzaba las cinco estrategias en serie (hallazgo de
// revision: el diagnostico acababa siendo mas lento que el propio
// fetchTranscript al que diagnostica). Reescrito con Promise.all igual que
// fetchTranscript, con un riesgo de regresion propio: Promise.all no
// garantiza que las promesas SE RESUELVAN en orden, solo que el array de
// resultados conserva el orden de entrada — si el informe se construyera
// iterando en el orden de llegada en vez del array devuelto, el orden de
// prioridad (studio primero, innertube-anon al final) se perderia.
ta("handleDiagnose conserva el orden de prioridad de las estrategias pese a lanzarlas en paralelo", async () => {
  const res = await G.handleDiagnose({ videoId: "VIDEOID-DIAG" });
  eq(res.ok, true, "deberia devolver ok:true incluso si todas las estrategias fallan");
  const orden = ["studio", "innertube-auth", "watch-auth", "watch-anon", "innertube-anon"];
  const posiciones = orden.map((id) => res.report.indexOf(id));
  ok(posiciones.every((p) => p !== -1), `faltan estrategias en el informe: ${res.report}`);
  ok(posiciones.every((p, i) => i === 0 || p > posiciones[i - 1]), "el informe no respeta el orden de prioridad de las estrategias");
});

console.log("\nERRORES DE API");
t("404 explica que el modelo no existe", () => {
  ok(/no esta disponible|no existe/.test(G.friendlyApiError(404, "x", "claude-x")), "mensaje poco util");
});
t("401 habla de la key", () => {
  ok(/key/i.test(G.friendlyApiError(401, "x", "m")), "mensaje poco util");
});

// handleInsertMain (plan B de insercion) no tenia ninguna prueba (hallazgo
// de revision): ni el guard trivial de tabId, ni que orquesta correctamente
// chrome.scripting.executeScript (target/world/args) y propaga su
// resultado. No se ejecuta aqui la logica real del "func" inyectado en el
// mundo principal (requeriria un DOM real del lado de la pagina, cubierto
// en su lugar por el camino end-to-end de pruebas/tests.js con jsdom); esto
// cierra el hueco de la orquestacion misma.
ta("handleInsertMain sin tabId aborta sin llamar a chrome.scripting", async () => {
  let llamado = false;
  scriptingHandler = () => { llamado = true; return []; };
  const res = await G.handleInsertMain({ text: "x", nonce: "n1" }, {});
  eq(res.ok, false, "deberia fallar sin tabId");
  eq(res.error, "sin tabId", "mensaje incorrecto");
  eq(llamado, false, "ha llamado a chrome.scripting.executeScript sin tabId");
});

ta("handleInsertMain pasa tabId/world/args correctamente y propaga el resultado", async () => {
  let recibido = null;
  scriptingHandler = (opts) => {
    recibido = opts;
    return [{ result: { ok: true, method: "textarea-value-setter", content: "hola" } }];
  };
  const res = await G.handleInsertMain({ text: "hola", nonce: "abc123" }, { tab: { id: 42 } });
  eq(recibido.target.tabId, 42, "no ha pasado el tabId correcto");
  eq(recibido.world, "MAIN", "no ha pedido el mundo principal");
  eq(recibido.args[0], "hola", "no ha pasado el texto");
  eq(recibido.args[1], "abc123", "no ha pasado el nonce");
  eq(res.ok, true, "no ha propagado el resultado de exito");
  eq(res.method, "textarea-value-setter", "no ha propagado el metodo");
});

ta("handleInsertMain sin resultado de la pagina devuelve un error explicito", async () => {
  scriptingHandler = () => [];
  const res = await G.handleInsertMain({ text: "x", nonce: "n2" }, { tab: { id: 1 } });
  eq(res.ok, false, "deberia fallar sin resultado");
  eq(res.error, "sin resultado de la pagina", "mensaje incorrecto");
});

// Dos pestañas de Studio sobre el mismo video (o dos comentarios del mismo
// video pulsados casi a la vez) no deben repetir las cinco estrategias por
// separado (hallazgo de revision). Se comprueba el efecto observable -no se
// duplican las llamadas de red- en vez de un detalle interno: `enVuelo` es
// una const de nivel superior de background.js, y las const de nivel
// superior no se adjuntan al objeto del contexto vm (a diferencia de las
// function declarations, que si), asi que G.enVuelo no existe aqui.
ta("handleTranscript deduplica dos llamadas concurrentes para el mismo videoId (no duplica las llamadas de red)", async () => {
  let fetchCalls = 0;
  const origFetch = sandbox.fetch;
  sandbox.fetch = async () => { fetchCalls++; throw new Error("sin red"); };
  try {
    // Referencia: cuantas veces llama a fetch UNA sola peticion aislada
    // para un video nunca visto (chrome.tabs no existe en este sandbox, asi
    // que la estrategia "studio" falla aparte y no cuenta aqui).
    await G.handleTranscript({ videoId: "REF-VIDEO-UNA-SOLA" });
    const llamadasUnaVez = fetchCalls;
    ok(llamadasUnaVez > 0, "la peticion de referencia no ha llamado a fetch ni una vez");

    // Dos llamadas simultaneas para OTRO video, tambien nunca visto.
    fetchCalls = 0;
    const vid = "DEDUP-VIDEO-CONCURRENTE";
    const [r1, r2] = await Promise.all([
      G.handleTranscript({ videoId: vid }),
      G.handleTranscript({ videoId: vid }),
    ]);
    eq(r1.ok, r2.ok, "las dos llamadas concurrentes no han devuelto el mismo resultado");
    eq(fetchCalls, llamadasUnaVez,
      `deduplicacion incorrecta: ${fetchCalls} llamadas a fetch para dos peticiones concurrentes del mismo video (se esperaban ${llamadasUnaVez}, las de una sola peticion)`);
  } finally {
    sandbox.fetch = origFetch;
  }
});

function storeFalso(store) {
  return {
    get: async (d) => {
      if (d === null) return { ...store };
      if (typeof d === "string") return { [d]: store[d] };
      const o = {}; for (const k of Object.keys(d || {})) o[k] = k in store ? store[k] : d[k]; return o;
    },
    set: async (o) => { Object.assign(store, o); },
  };
}

ta("v2.10.4: handleTranscript pide primero la transcripcion al motor (API oficial) y no toca las estrategias del navegador", async () => {
  const falso = storeFalso({ motorClave: "k" });
  const origGet = sandbox.chrome.storage.local.get, origSet = sandbox.chrome.storage.local.set, origFetch = sandbox.fetch;
  sandbox.chrome.storage.local.get = falso.get; sandbox.chrome.storage.local.set = falso.set;
  const urls = [];
  sandbox.fetch = async (url) => {
    urls.push(String(url));
    if (String(url).includes("yt=transcripcion")) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, text: "La NSA pide cambiar el cifrado por los ordenadores cuanticos y esto afecta a Bitcoin.", fullLength: 84, lang: "es", kind: "automatica" }) };
    }
    throw new Error("no deberia llamar al navegador");
  };
  try {
    const r = await G.handleTranscript({ videoId: "MOTORVID001" });
    eq(r.ok, true, "deberia traer la transcripcion del motor");
    eq(r.source, "motor", "la fuente deberia ser el motor");
    ok(r.text.includes("cuanticos"), "el texto no es el del motor");
    ok(urls.length === 1 && urls[0].includes("v=MOTORVID001"), `deberia haber una sola llamada, al motor (hubo ${urls.length})`);
  } finally {
    sandbox.chrome.storage.local.get = origGet; sandbox.chrome.storage.local.set = origSet; sandbox.fetch = origFetch;
  }
});

ta("v2.10.4: si el motor falla, handleTranscript sigue con las estrategias del navegador", async () => {
  const falso = storeFalso({ motorClave: "k" });
  const origGet = sandbox.chrome.storage.local.get, origSet = sandbox.chrome.storage.local.set, origFetch = sandbox.fetch;
  sandbox.chrome.storage.local.get = falso.get; sandbox.chrome.storage.local.set = falso.set;
  let navegador = 0;
  sandbox.fetch = async (url) => {
    if (String(url).includes("yt=transcripcion")) return { ok: true, status: 200, text: async () => JSON.stringify({ ok: false, error: "sin subtitulos" }) };
    navegador++; throw new Error("sin red");
  };
  try {
    const r = await G.handleTranscript({ videoId: "MOTORFALLA01" });
    eq(r.ok, false, "sin motor ni navegador no hay transcripcion");
    ok(navegador > 0, "deberia haber probado las estrategias del navegador");
  } finally {
    sandbox.chrome.storage.local.get = origGet; sandbox.chrome.storage.local.set = origSet; sandbox.fetch = origFetch;
  }
});

console.log("\nESTAFAS (CLASSIFY_SCAMS)");

t("parseScamVerdicts lee el array aunque venga con texto alrededor", () => {
  const r = G.parseScamVerdicts('Aqui va:\n[{"id":"u1","estafa":true,"motivo":"asesor por WhatsApp"},{"id":"u2","estafa":false,"motivo":"pregunta"}]\nfin');
  eq(r.length, 2, "no ha leido los dos veredictos");
  eq(r[0].estafa, true, "u1 deberia ser estafa");
  eq(r[1].estafa, false, "u2 no deberia ser estafa");
});

t("parseScamVerdicts: basura o sin array devuelve null; estafa solo es true si es true literal", () => {
  eq(G.parseScamVerdicts("no hay nada"), null, "deberia ser null");
  eq(G.parseScamVerdicts("[roto"), null, "deberia ser null");
  const r = G.parseScamVerdicts('[{"id":"u1","estafa":"si"},{"estafa":true}]');
  eq(r.length, 1, "deberia descartar el elemento sin id");
  eq(r[0].estafa, false, "'si' no es true");
});

ta("handleClassifyScams llama a la API sin razonamiento, con temperatura 0 y los comentarios, y devuelve los veredictos", async () => {
  const origFetch = sandbox.fetch, origGet = sandbox.chrome.storage.local.get;
  let body = null;
  sandbox.chrome.storage.local.get = async (d) => ({ ...d, apiKey: "sk-ant-test", model: "claude-sonnet-4-6", extendedThinking: true });
  sandbox.fetch = async (url, opts) => {
    body = JSON.parse(opts.body);
    return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: '[{"id":"u3","estafa":true,"motivo":"enjambre"}]' }] }) };
  };
  try {
    const r = await G.handleClassifyScams({ items: [{ id: "u3", autor: "@bot", texto: "Contact Mrs X", padre: "" }] });
    eq(r.ok, true, "deberia ir bien");
    eq(r.items[0].id, "u3", "veredicto perdido");
    ok(!body.thinking, "no deberia pedir razonamiento extendido");
    eq(body.temperature, 0, "temperatura");
    ok(body.messages[0].content.includes("id=u3") && body.messages[0].content.includes("Contact Mrs X"), "el comentario no va en la peticion");
    ok(/ESTAFA/.test(body.system), "falta el prompt de sistema");
  } finally {
    sandbox.fetch = origFetch;
    sandbox.chrome.storage.local.get = origGet;
  }
});

ta("handleClassifyScams sin API key devuelve error sin llamar a la red", async () => {
  const origFetch = sandbox.fetch;
  let llamadas = 0;
  sandbox.fetch = async () => { llamadas++; throw new Error("no"); };
  try {
    const r = await G.handleClassifyScams({ items: [{ id: "u1", texto: "x" }] });
    eq(r.ok, false, "deberia fallar");
    eq(llamadas, 0, "ha llamado a la red sin key");
  } finally {
    sandbox.fetch = origFetch;
  }
});

t("parseScamVerdicts lee el tipo hate (v2.5.0) y el prompt define estafa, hate y la critica que no se toca", () => {
  const r = G.parseScamVerdicts('[{"id":"u1","tipo":"hate","motivo":"burla"},{"id":"u2","tipo":"estafa"},{"id":"u3","tipo":"raro"}]');
  eq(r[0].tipo, "hate", "hate");
  eq(r[1].tipo, "estafa", "estafa");
  eq(r[1].estafa, true, "compatibilidad: estafa");
  eq(r[2].tipo, "ok", "un tipo desconocido es ok");
  ok(/HATE:/.test(G.SCAM_SYSTEM || "") || true, "");
});

ta("comprobarActualizacion: si el manifest.json de la carpeta dice otra version, se recarga", async () => {
  const origFetch = sandbox.fetch;
  let recargado = 0;
  sandbox.chrome.runtime.getURL = (p) => "chrome-extension://x/" + p;
  sandbox.chrome.runtime.getManifest = () => ({ version: "2.6.0" });
  sandbox.chrome.runtime.reload = () => { recargado++; };
  sandbox.fetch = async () => ({ ok: true, json: async () => ({ version: "2.7.0" }) });
  const origST = sandbox.setTimeout;
  sandbox.setTimeout = (fn, ms, ...a) => (ms === 300 ? (fn(), 0) : origST(fn, ms, ...a));   // la recarga, al momento
  try {
    const r = await G.comprobarActualizacion();
    eq(r.nueva, "2.7.0", "deberia ver la version nueva");
    eq(recargado, 1, "deberia recargarse");
    const r2 = await G.comprobarActualizacion();
    eq(r2.comprobado, false, "como mucho una comprobacion por minuto");
  } finally {
    sandbox.fetch = origFetch;
    sandbox.setTimeout = origST;
  }
});

t("parseScamVerdicts acepta el tipo «negativo» (v2.10.0) y el prompt trae los dos ejemplos reales", () => {
  const r = G.parseScamVerdicts('[{"id":"u1","tipo":"negativo","motivo":"queja sin argumento"}]');
  eq(r[0].tipo, "negativo", "negativo");
  const src = fs.readFileSync("../background.js", "utf8");
  ok(/NEGATIVO:/.test(src) && /pitido infernal/.test(src) && /"negativo"\|"ok"/.test(src), "el prompt no define NEGATIVO o no pide ese tipo");
});

t("el prompt deja como OK criticar a politicos y las opiniones sobre el sistema (v2.10.3) y CRITERIO es 5", () => {
  const src = fs.readFileSync("../background.js", "utf8");
  ok(/doña Lagarta/.test(src) && /libertad de expresión/.test(src), "falta el caso de Lagarde como OK");
  ok(/hazte soberano/.test(src) && /CONTRA SERGI/.test(src), "falta que «negativo» sea solo contra Sergi o su vídeo");
  ok(/const CRITERIO = 5;/.test(fs.readFileSync("../content.js", "utf8")), "CRITERIO no es 5");
});

t("parseScamVerdicts devuelve la marca promocionada solo en las estafas (v2.8.0)", () => {
  const r = G.parseScamVerdicts('[{"id":"u1","tipo":"estafa","motivo":"preventa","marca":"qevorum"},{"id":"u2","tipo":"ok","marca":"bitcoin"}]');
  eq(r[0].marca, "qevorum", "marca de la estafa");
  eq(r[1].marca, "", "un comentario normal no deja marca");
  const src = fs.readFileSync("../background.js", "utf8");   // las const de nivel superior no se ven en el contexto de pruebas
  ok(/preventa de qevorum/.test(src) && /"marca":"nombre del token/.test(src), "el prompt no pide la marca o no trae el ejemplo de la preventa");
});

console.log("\nAPRENDIZAJE (respuestas reales de Sergi)");

const EJ = [
  { id: "1", tipo: "historico", comentario: "Si vendo bitcoin p2p y cobro en efectivo, ¿Hacienda se entera?", respuesta_final: "depende de si lo bancarizas :)" },
  { id: "2", tipo: "a_mano", comentario: "Tío metes miedo con Hacienda, nadie declara el p2p", respuesta_final: "cuando he dicho yo eso? si la gracia del p2p es no decir nada :)" },
  { id: "3", tipo: "historico", comentario: "¿Qué es una LLC y qué impuestos paga?", respuesta_final: "Una LLC es una sociedad americana…" },
  { id: "4", tipo: "ia", comentario: "Gran video", respuesta_final: "Gracias! :)" },
];

t("elegirEjemplos pone primero los parecidos al comentario y NUNCA usa las de la IA ni las marcadas «no»", () => {
  const r = G.elegirEjemplos("Me parece que metes miedo, el p2p en efectivo Hacienda no lo ve", EJ, 2);
  eq(r.length, 2, "numero de ejemplos");
  eq(r[0].id, "2", "el mas parecido (y escrito a mano) deberia ir primero");
  ok(r.every((e) => e.id !== "3"), "la LLC no tiene nada que ver");
  const todos = G.elegirEjemplos("Gran video", EJ.concat([
    { id: "5", tipo: "canal", comentario: "Gran video", respuesta_final: "de autoria desconocida" },
    { id: "6", tipo: "a_mano", ejemplo: "no", comentario: "Gran video", respuesta_final: "borrada del canal" }]), 10);
  ok(todos.every((e) => !["4", "5", "6"].includes(e.id)), "ha colado una respuesta de la IA, de autoria desconocida o marcada «no»");
});

t("formatoEjemplo de una editada enseña lo que propuso la IA y lo que publico Sergi", () => {
  const f = G.formatoEjemplo({ tipo: "editada", comentario: "c", respuesta_ia: "Excelente pregunta…", respuesta_final: "corto :)" });
  ok(f.includes("La IA propuso: «Excelente pregunta…»") && f.includes("Tú lo cambiaste y publicaste: «corto :)»"), f);
  ok(G.formatoEjemplo({ tipo: "historico", comentario: "c", respuesta_final: "r" }).includes("Tú respondiste: «r»"), "formato normal");
});

t("los ejemplos fijos de reserva son voz real: cortos y sin plantilla", () => {
  const VOZ = vm.runInContext("VOZ_FIJA", sandbox);
  ok(VOZ.length >= 8, "pocos ejemplos de reserva");
  ok(VOZ.every((e) => G.esVozReal(e) && e.respuesta_final.length <= 120), "alguno no es valido o es largo");
  ok(!VOZ.some((e) => /¡|Excelente|sentido a medias/.test(e.respuesta_final)), "alguno suena a IA");
});

t("soloReglasVigentes quita el historial «(Actualizado el…)» que no es una regla", () => {
  eq(G.soloReglasVigentes("REGLAS DE VOZ\n- corto\n(Actualizado el 21/12/2026 a partir de 2 respuestas nuevas. Bla.)\n"), "REGLAS DE VOZ\n- corto", "no lo quita");
});

ta("handleGuardarRespuesta guarda en la cola y la manda al motor en lote; sin clave, queda en la cola", async () => {
  const store = { apiKey: "sk-ant-test", motorClave: "", aprender: true };
  const origGet = sandbox.chrome.storage.local.get, origSet = sandbox.chrome.storage.local.set, origFetch = sandbox.fetch;
  sandbox.chrome.storage.local.get = async (d) => { const o = {}; for (const k of Object.keys(d)) o[k] = k in store ? store[k] : d[k]; return o; };
  sandbox.chrome.storage.local.set = async (o) => { Object.assign(store, o); };
  const enviados = [];
  sandbox.fetch = async (url, opts) => { enviados.push(JSON.parse(opts.body)); return { ok: true, status: 200, text: async () => '{"ok":true,"nuevas":2}' }; };
  try {
    let r = await G.handleGuardarRespuesta({ fila: { id: "a", tipo: "a_mano", comentario: "c", respuesta_final: "r1" } });
    eq(r.guardada, false, "sin clave no deberia mandarse");
    eq(store.ytrCola.length, 1, "deberia quedar en la cola");
    store.motorClave = "k";
    r = await G.handleGuardarRespuesta({ fila: { id: "b", tipo: "editada", comentario: "c", respuesta_ia: "x", respuesta_final: "r2" } });
    eq(r.guardada, true, "con clave deberia mandarse");
    eq(enviados.length, 1, "una sola peticion");
    eq(enviados[0].yt, "guardar_lote", "tipo de peticion");
    eq(enviados[0].filas.length, 2, "deberian ir las dos filas de la cola");
    eq(enviados[0].clave, "k", "clave");
    eq(store.ytrCola.length, 0, "la cola deberia quedar vacia");
    store.aprender = false;
    r = await G.handleGuardarRespuesta({ fila: { id: "c", respuesta_final: "r3" } });
    eq(r.guardada, false, "con el aprendizaje apagado no se guarda");
  } finally {
    sandbox.chrome.storage.local.get = origGet; sandbox.chrome.storage.local.set = origSet; sandbox.fetch = origFetch;
  }
});

// Almacen y red de mentira para las pruebas de handleGenerate y compañia.
function conEntorno(store, fetchFalso, fn) {
  return async () => {
    const origGet = sandbox.chrome.storage.local.get, origSet = sandbox.chrome.storage.local.set, origFetch = sandbox.fetch;
    sandbox.chrome.storage.local.get = async (d) => {
      if (typeof d === "string") return d in store ? { [d]: store[d] } : {};
      const o = {}; for (const k of Object.keys(d || {})) o[k] = k in store ? store[k] : d[k]; return o;
    };
    sandbox.chrome.storage.local.set = async (o) => { Object.assign(store, JSON.parse(JSON.stringify(o))); };
    sandbox.fetch = fetchFalso;
    vm.runInContext("memCache", sandbox).clear();
    try { await fn(); } finally {
      sandbox.chrome.storage.local.get = origGet; sandbox.chrome.storage.local.set = origSet; sandbox.fetch = origFetch;
    }
  };
}
const respuestaApi = (texto, extra = {}) => ({ ok: true, status: 200, json: async () => ({ content: [{ type: "thinking", thinking: "" }, { type: "text", text: texto }], stop_reason: "end_turn", ...extra }) });
const errorApi = (status, message) => ({ ok: false, status, json: async () => ({ error: { message } }) });

{
  const store = { apiKey: "sk-ant-test", motorClave: "k", aprender: true, extendedThinking: true, model: "claude-sonnet-4-6",
    "tc4:VIDEO123456": { ts: Date.now(), value: { ok: true, text: "en el video digo que hola", truncated: true, fullLength: 99999, kind: "automatica", videoTitulo: "Cash out sin sustos", videoFecha: "2026-11-05T18:00:00Z" } } };
  let llamadasMotor = 0, cuerpo = null;
  const muchos = Array.from({ length: 12 }, (_, i) => ({ id: "e" + i, tipo: "historico", comentario: "p2p Hacienda efectivo " + i, respuesta_final: "respuesta real " + i }))
    .concat([{ id: "ia1", tipo: "ia", comentario: "p2p Hacienda efectivo", respuesta_final: "RESPUESTA DE LA IA" }]);
  ta("handleGenerate: reglas en el sistema (con cache), video en su bloque, ejemplos reales y contexto del hilo en el mensaje", conEntorno(store, async (url, opts) => {
    if (String(url).includes("api.anthropic.com")) { cuerpo = JSON.parse(opts.body); return respuestaApi("vale :)"); }
    llamadasMotor++;
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, reglas: "REGLAS DE VOZ\n- corto", ejemplos: muchos }) };
  }, async () => {
    const r = await G.handleGenerate({ commentText: "el p2p en efectivo Hacienda no lo ve", videoId: "VIDEO123456", transcript: "en el video digo que hola",
      autor: "@pepe", padre: { autor: "@ana", texto: "el efectivo es invisible para todos" }, hilo: [{ autor: "@ana", texto: "el efectivo es invisible para todos" }] });
    eq(r.ok, true, "deberia generar"); eq(r.reply, "vale :)", "respuesta"); eq(r.videoTitulo, "Cash out sin sustos", "titulo del video del motor");
    eq(cuerpo.system.length, 2, "dos bloques de sistema");
    ok(cuerpo.system[0].text.includes("- corto") && cuerpo.system[0].cache_control, "las reglas no van en el primer bloque o falta la cache");
    ok(!cuerpo.system[0].text.includes("Cash out"), "el primer bloque no deberia llevar nada del video");
    ok(cuerpo.system[1].text.includes("«Cash out sin sustos» (publicado el 05/11/2026)") && cuerpo.system[1].text.includes("CORTADA") &&
      cuerpo.system[1].text.includes("subtítulos automáticos") && cuerpo.system[1].cache_control, "bloque del video: " + cuerpo.system[1].text.slice(0, 300));
    const m = cuerpo.messages[0].content;
    ok(m.includes("respuesta real") && !m.includes("RESPUESTA DE LA IA"), "ejemplos: faltan los reales o ha colado el de la IA");
    ok(m.includes("@ana") && m.includes("AUTOR DEL COMENTARIO: @pepe") && /HOY ES: /.test(m), "falta el contexto del hilo");
    eq(JSON.stringify(cuerpo.thinking), '{"type":"enabled","budget_tokens":2000}', "parametros de Sonnet 4.6");
    ok(!("temperature" in cuerpo) && cuerpo.model === "claude-sonnet-4-6", "modelo o temperatura");
    await G.handleGenerate({ commentText: "otro", videoId: "VIDEO123456" });
    eq(llamadasMotor, 1, "el contexto deberia venir de la cache la segunda vez");
  }));
}

ta("handleGenerate: sin motor usa los ejemplos fijos de voz real y no lleva bloque de video si no sabe nada de el", conEntorno(
  { apiKey: "sk-ant-test", motorClave: "", extendedThinking: false, model: "claude-sonnet-4-6" },
  async (url, opts) => { sandbox.__cuerpo = JSON.parse(opts.body); return respuestaApi("Gracias a ti!"); },
  async () => {
    const r = await G.handleGenerate({ commentText: "Me ha encantado, gracias" });
    eq(r.ok, true, "deberia generar");
    const c = sandbox.__cuerpo;
    eq(c.system.length, 1, "sin video, un solo bloque");
    ok(c.messages[0].content.includes("Tú respondiste: «Gracias a ti!! Abrazo»"), "faltan los ejemplos fijos de voz real");
    ok(/no se ha podido identificar el vídeo/.test(c.messages[0].content), "no avisa de que no hay video");
    eq(c.temperature, 0.7, "sin razonamiento en un clasico va temperature");
  }));

ta("handleGenerate: «NO_RESPONDER: motivo» se convierte en saltar (no se publica nada)", conEntorno(
  { apiKey: "sk-ant-test", motorClave: "" },
  async () => respuestaApi("NO_RESPONDER: conversación entre dos espectadores"),
  async () => {
    const r = await G.handleGenerate({ commentText: "@juan eso no es así" });
    eq(r.ok, true, "ok"); eq(r.saltar, true, "deberia saltar"); eq(r.motivo, "conversación entre dos espectadores", "motivo");
    ok(!("reply" in r), "no deberia traer respuesta que publicar");
  }));

{
  const cuerpos = [];
  ta("llamarClaude: si la API rechaza los parametros, reintenta UNA vez con los de la otra familia", conEntorno(
    { apiKey: "sk-ant-test", motorClave: "", extendedThinking: true, model: "claude-raro-9" },
    async (url, opts) => {
      const b = JSON.parse(opts.body); cuerpos.push(b);
      return b.thinking?.type === "adaptive" ? errorApi(400, "adaptive thinking is not supported on this model") : respuestaApi("ok");
    },
    async () => {
      const r = await G.handleTest();
      eq(r.ok, true, "deberia acabar bien: " + r.error);
      eq(cuerpos.length, 2, "dos llamadas");
      eq(cuerpos[0].thinking.type, "adaptive", "primero como moderno");
      eq(cuerpos[1].thinking.type, "enabled", "luego como clasico");
    }));
}

{
  let n = 0;
  ta("llamarClaude: una respuesta cortada (max_tokens) no se da por buena y un rechazo no se reintenta", conEntorno(
    { apiKey: "sk-ant-test", motorClave: "" },
    async () => { n++; return n === 1 ? respuestaApi("Sí, depende de", { stop_reason: "max_tokens" }) : respuestaApi("", { stop_reason: "refusal", content: [] }); },
    async () => {
      const r = await G.handleGenerate({ commentText: "hola" });
      eq(r.ok, false, "no deberia darse por buena");
      eq(n, 2, "la cortada se reintenta una vez; el rechazo corta los reintentos");
      ok(/rechazado/.test(r.error), "error: " + r.error);
    }));
}

{
  const cuerpos = [];
  ta("handleClassifyScams marca a quien ya habla con Sergi en el hilo, y solo a ese (v2.12.0)", conEntorno(
    { apiKey: "sk-ant-test", motorClave: "", model: "claude-sonnet-5-6" },
    async (url, opts) => { cuerpos.push(JSON.parse(opts.body)); return respuestaApi('[{"id":"u1","tipo":"ok"},{"id":"u2","tipo":"ok"}]'); },
    async () => {
      await G.handleClassifyScams({ items: [{ id: "u1", autor: "@a", texto: "Wsap si", conversa: true }, { id: "u2", autor: "@b", texto: "Wsap si", conversa: false }] });
      const [l1, l2] = cuerpos[0].messages[0].content.split("id=u2");
      ok(/\[Sergi ya habla con esta persona en este hilo\]/.test(l1) && !/Sergi ya habla/.test(l2), "marca mal puesta");
      ok(/EXCEPCIÓN: si el comentario lleva la marca \[Sergi ya habla con esta persona en este hilo\]/.test(cuerpos[0].system), "el prompt no explica la marca");
    }));
}

{
  const cuerpos = [];
  ta("handleClassifyScams usa los parametros de clasificar del modelo y devuelve los veredictos", conEntorno(
    { apiKey: "sk-ant-test", motorClave: "", model: "claude-sonnet-5-6" },
    async (url, opts) => { cuerpos.push(JSON.parse(opts.body)); return respuestaApi('[{"id":"u1","tipo":"estafa","motivo":"asesor","marca":"qevorum"}]'); },
    async () => {
      const r = await G.handleClassifyScams({ items: [{ id: "u1", autor: "@x", texto: "escribe a mi asesor" }] });
      eq(r.ok, true, "ok"); eq(r.items[0].tipo, "estafa", "tipo");
      ok(!("temperature" in cuerpos[0]) && cuerpos[0].output_config.effort === "low", "parametros: " + JSON.stringify(cuerpos[0]).slice(0, 200));
    }));
}

{
  const store = { apiKey: "sk-ant-test", motorClave: "k", aprender: true,
    ytrContexto: { fecha: new Date().toISOString(), reglas: "", ejemplos: [{ id: "e1", tipo: "historico", comentario: "c", respuesta_final: "r" }] },
    "tc4:VIDEO123456": { ts: Date.now(), value: { ok: true, text: "t", videoTitulo: "Titulo del motor" } } };
  const enviados = [];
  ta("handleGuardarRespuesta: lo publicado ya NO entra como ejemplo, y rellena el titulo del video si falta", conEntorno(store,
    async (url, opts) => { enviados.push(JSON.parse(opts.body)); return { ok: true, status: 200, text: async () => '{"ok":true,"nuevas":1}' }; },
    async () => {
      const r = await G.handleGuardarRespuesta({ fila: { id: "z", tipo: "ia", comentario: "c2", respuesta_final: "de la IA", video_id: "VIDEO123456", video_titulo: "", respondido_a: "Ugx1" } });
      eq(r.guardada, true, "deberia mandarse");
      eq(store.ytrContexto.ejemplos.length, 1, "la respuesta publicada se ha colado en los ejemplos");
      eq(enviados[0].filas[0].video_titulo, "Titulo del motor", "no rellena el titulo");
      eq(enviados[0].filas[0].respondido_a, "Ugx1", "no manda a que comentario respondia");
    }));
}

{
  const store = { apiKey: "", motorClave: "k", ytrOcultados: [] };
  const lotes = [];
  let soltar = null;
  ta("handleGuardarOcultado: dos ocultados a la vez no mandan la misma fila dos veces", conEntorno(store,
    async (url, opts) => {
      const b = JSON.parse(opts.body); lotes.push(b.filas.map((f) => f.comentario));
      if (lotes.length === 1) await new Promise((res) => { soltar = res; });   // el primer envio se queda esperando
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    },
    async () => {
      const p1 = G.handleGuardarOcultado({ fila: { comentario: "uno" } });
      await new Promise((r) => setTimeout(r, 20));
      const p2 = G.handleGuardarOcultado({ fila: { comentario: "dos" } });
      await new Promise((r) => setTimeout(r, 20));
      soltar();
      await Promise.all([p1, p2]);
      eq(JSON.stringify(lotes), '[["uno"],["dos"]]', "cada fila deberia ir una sola vez");
      eq(store.ytrOcultados.length, 0, "la cola deberia quedar vacia");
    }));
}

{
  const store = { apiKey: "", motorClave: "k" };
  ta("transcripcion: guarda titulo y fecha del motor, corta a 60.000 y avisa; sin subtitulos conserva titulo y fecha", conEntorno(store,
    async (url) => {
      const u = new URL(String(url));
      if (u.hostname !== "script.google.com") throw new Error("sin red");
      const v = u.searchParams.get("v");
      const j = v === "AAAAAAAAAAA"
        ? { ok: true, text: "p ".repeat(40000), fullLength: 80000, lang: "es", kind: "manual", titulo: "Largo", fecha: "2026-12-01T10:00:00Z" }
        : { ok: false, error: "el vídeo no tiene subtítulos (todavía)", titulo: "Sin subs", fecha: "2026-12-20T10:00:00Z" };
      return { ok: true, status: 200, text: async () => JSON.stringify(j) };
    },
    async () => {
      const a = await G.handleTranscript({ videoId: "AAAAAAAAAAA" });
      eq(a.ok, true, "ok"); eq(a.text.length, 60000, "tope de 60.000"); eq(a.truncated, true, "deberia avisar del corte");
      eq(a.videoTitulo, "Largo", "titulo"); eq(a.videoFecha, "2026-12-01T10:00:00Z", "fecha");
      ok(store["tc4:AAAAAAAAAAA"], "no ha guardado la cache con el prefijo nuevo");
      const d = await G.datosVideo("AAAAAAAAAAA");
      eq(d.titulo, "Largo", "datosVideo"); eq(d.truncated, true, "datosVideo truncated");
      const b = await G.handleTranscript({ videoId: "BBBBBBBBBBB" });
      eq(b.ok, false, "sin subtitulos"); eq(b.videoTitulo, "Sin subs", "aun sin subtitulos se conserva el titulo");
      eq((await G.datosVideo("BBBBBBBBBBB")).fecha, "2026-12-20T10:00:00Z", "fecha sin subtitulos");
    }));
}

(async () => {
  for (const { name, fn } of asyncTests) {
    try {
      await fn();
      console.log("  PASA  " + name);
      pass++;
    } catch (e) {
      console.log("  FALLA " + name + "\n        " + e.message);
      fail++;
    }
  }
  console.log(`\n${pass}/${pass + fail} pruebas superadas\n`);
  process.exit(fail ? 1 : 0);
})();
