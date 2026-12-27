/* ============================================================================
   YouTube Reply Assistant v2 — content script
   ----------------------------------------------------------------------------
   Diferencias clave frente a la v1:

   1. ARRANQUE AUTOMATICO. El manifest inyecta este script en TODO
      studio.youtube.com. La activacion/desactivacion se decide aqui dentro
      vigilando location.href con un sondeo de 400 ms. No depende de parchear
      history.pushState (que en la v1 nunca funcionaba: el parche vivia en el
      mundo aislado del content script y la pagina llama al pushState del
      mundo principal).

   2. UN SOLO CLIC. generar -> abrir caja -> insertar -> VERIFICAR -> enviar.

   3. NUNCA PUBLICA A CIEGAS. Cada paso se verifica antes de pasar al
      siguiente. Si cualquier verificacion falla, el flujo ABORTA y deja el
      texto disponible (panel + portapapeles). Nunca publica vacio, nunca
      publica en la fila equivocada, nunca publica a medias.
   ========================================================================== */

(() => {
  "use strict";

  if (window.__YRA2_LOADED__) return;
  window.__YRA2_LOADED__ = true;

  /* ── Constantes ─────────────────────────────────────────────────────────── */

  const BTN_CLASS = "yra2-btn";
  const MARK = "data-yra2";
  const LABEL_IDLE = "✨ Responder con IA";
  // El canal ya contesto despues de este comentario: el boton sigue, pero con otro texto, para que en una ronda solo se
  // pulsen los «✨ Responder con IA» (v2.11.0).
  const LABEL_HECHO = "✨ Volver a responder";
  const MSG_MOVIDA = "La lista ha cambiado: no se ha publicado. Vuelve a pulsar.";
  const MSG_INCIERTO = "No he podido confirmar si se publicó: compruébalo antes de repetir.";

  // send()'s generico es de 45 s (pensado para idas y vueltas cortas), pero
  // GENERATE_REPLY la bate de largo: background.js reintenta hasta 3 veces
  // (backoff 0/1500/4000 ms) con un timeout de API de 120000 ms CADA intento
  // (vease API_TIMEOUT_MS alla), y el razonamiento extendido por si solo ya
  // puede tardar mas de 45 s en una API cargada. Con el tope generico, el
  // content script se rendia y mostraba "no ha respondido" mientras el
  // service worker seguia trabajando de verdad (y su resultado, al llegar
  // tarde, se descartaba en silencio): un reintento perfectamente valido se
  // reportaba como fallo (hallazgo de revision).
  const GEN_REPLY_TIMEOUT_MS = 150000;
  // Cuanto se sigue mirando si una respuesta ha salido, tras los primeros 6 s (el banco de pruebas lo acorta).
  const CONFIRMAR_MS = window.__YRA2_CONFIRMAR_MS__ || 24000;

  // apiKey NO esta en este DEFAULTS a proposito (hallazgo de revision): el
  // content script corre inyectado en studio.youtube.com, y aunque el
  // "isolated world" lo protege del JS de la propia pagina, cualquier
  // extension con permiso "debugger" podria inspeccionar su heap via Chrome
  // DevTools Protocol. Con esta clave fuera del filtro de
  // chrome.storage.local.get(DEFAULTS) en getSettings(), la key real nunca
  // llega a este contexto: la presencia se comprueba con el mensaje
  // HAS_API_KEY, que el service worker resuelve sin revelar el valor.
  const DEFAULTS = {
    model: "claude-sonnet-4-6",
    extendedThinking: true,
    extraContext: "",
    customInstructions: "",
    mode: "auto", // "auto" = publica sola | "review" = siempre revisar
    countdown: 4, // segundos de ventana de escape; 0 = publica al instante
    requireTranscript: true, // sin transcripcion -> no publica sola
    likeOnPublish: true, // dar "me gusta" al comentario tras publicar la respuesta
    emojiReply: true, // comentarios de solo emoticonos o elogio corto -> responder con un emoticono
    emojiReplyText: "🤙", // el emoticono con el que se responde
    limpieza: true, // tras cada «Responder con IA», ocultar del canal los comentarios de estafa y hate
    debug: true,
  };

  const log = (...a) => {
    if (state.cfg?.debug !== false) console.log("%c[YRA2]", "color:#1a5fd8;font-weight:700", ...a);
  };
  const warn = (...a) => console.warn("[YRA2]", ...a);

  /* ── Estado global ──────────────────────────────────────────────────────── */

  const state = {
    active: false,
    busy: false, // cerrojo: un solo flujo simultaneo
    ocultando: false, // el cerrojo lo tiene la limpieza (no una respuesta)
    enCola: false, // un «Responder con IA» espera a que la limpieza suelte el cerrojo
    destinos: {}, // respuestas publicadas → id del comentario al que contestan (yraDestinos)
    saltados: {}, // comentarios que la IA no ha contestado porque duda (yraSaltados)
    ajenos: new WeakSet(), // botones ya leidos que no son «Responder»
    cfg: { ...DEFAULTS },
    observer: null,
    scanTimer: null,
    routeTimer: null,
    processed: new WeakSet(),
    abort: null, // funcion para cancelar la cuenta atras en curso
  };

  /* ── Selectores de YouTube Studio ───────────────────────────────────────── */

  // Contenedores de hilo, de mas a menos especifico. Se usan para acotar la
  // busqueda del campo de respuesta y del boton de enviar a la fila correcta.
  const THREAD_TAGS = [
    "ytcp-comment-thread",
    "ytcp-comment",
    "ytcp-comment-item",
    "ytcp-comment-info",
    "ytcp-comment-snippet",
  ];

  const EN_HILO = THREAD_TAGS.join(", ");

  const COMMENT_SELECTORS = [
    "ytcp-comment-thread",
    "ytcp-comment-info",
    "ytcp-comment-snippet",
    "ytcp-comment-item",
    ".ytcp-comment-item",
    "[class*='comment-item']",
    ".comment-card",
  ];

  const TEXT_SELECTORS = [
    "#content-text",
    "[id='content-text']",
    "yt-attributed-string#content-text",
    "yt-attributed-string",
    ".comment-text",
    "#comment-text",
    "[id='comment-text']",
    "yt-formatted-string.comment-text",
    "[class*='content-text']",
    "[class*='comment-text']",
    ".snippet-text",
    "ytcp-mention-text",
  ];

  const ACTION_SELECTORS = [
    ".comment-actions",
    ".action-buttons",
    "[class*='comment-actions']",
    "[class*='action-buttons']",
    ".reply-button-container",
    ".comment-item-footer",
  ];

  const ROW_VIDEO_TITLE_SELECTORS = [
    ".video-title",
    "[class*='video-title']",
    "ytcp-video-info .title",
    ".comment-video-title",
    "[class*='video-snippet'] .title",
    "a[href*='/video/'] span",
  ];

  const PAGE_DESCRIPTION_SELECTORS = [
    "ytcp-video-info .description",
    "#description",
    ".video-description",
  ];

  // El campo de respuesta real de Studio (confirmado con diagnostico-dom.js
  // contra el DOM real, no deducido) es un <textarea> normal dentro de
  // ytcp-commentbox, NO un contenteditable. Se mantienen los selectores de
  // contenteditable por si Studio varia el editor segun el tipo de dialogo,
  // pero el caso real y verificado es el ultimo de la lista.
  const FIELD_SELECTOR = [
    "div#contenteditable-root",
    "ytcp-mentionable-textarea [contenteditable='true']",
    "ytcp-form-textarea [contenteditable='true']",
    "div[contenteditable='true']",
    "ytcp-commentbox textarea",
  ].join(", ");

  const OPEN_TEXTS = ["responder", "reply", "respondre"];
  const SUBMIT_TEXTS = ["responder", "reply", "comentar", "comment", "publicar", "respondre"];
  const CANCEL_TEXTS = ["cancelar", "cancel", "cancel·lar"];

  /* ==========================================================================
     1. VIGILANCIA DE RUTA  —  el arranque automatico
     ========================================================================== */

  function isCommentsRoute() {
    return /\/comments?(\/|$|\?|#)/.test(location.pathname + location.search);
  }

  function watchRoute() {
    let last = "";
    const check = () => {
      const href = location.href;
      if (href === last) return;
      last = href;
      const should = isCommentsRoute();
      if (should && !state.active) {
        activate();
      } else if (should && state.active) {
        // Hemos vuelto a una ruta de comentarios mientras seguiamos activos
        // (nunca llego a desactivarse porque habia una publicacion en curso
        // cuando se salio, ver la rama de abajo): el aplazamiento ya no
        // aplica. Sin esto, releaseBusy() desactivaria la extension al
        // terminar aunque el usuario siga legitimamente en /comments.
        state.pendingDeactivate = false;
      } else if (!should && state.active) {
        if (state.busy) {
          // Publicando ahora mismo: si esto es un cambio de ruta interno de
          // Studio (por ejemplo al abrir un dialogo) y no un abandono real
          // de la pagina, desactivar aqui borraria el panel o la cuenta
          // atras en pleno vuelo (hipotesis H3 del traspaso). Se aplaza.
          state.pendingDeactivate = true;
          warn("Cambio de ruta durante una publicacion; se aplaza la desactivacion.");
        } else {
          deactivate();
        }
      }
    };
    check();
    state.routeTimer = setInterval(check, 400);
    // Señales complementarias (no imprescindibles, pero aceleran la reaccion)
    window.addEventListener("popstate", check);
    window.addEventListener("hashchange", check);
    window.addEventListener("yt-navigate-finish", check);
  }

  async function activate() {
    state.active = true;
    state.cfg = await getSettings();
    const guardado = await leerLocal({ yraSaltados: {}, yraDestinos: {} });
    state.saltados = guardado.yraSaltados || {};
    state.destinos = guardado.yraDestinos || {};
    log("Activado en", location.pathname);

    state.observer = new MutationObserver(() => {
      clearTimeout(state.scanTimer);
      state.scanTimer = setTimeout(scan, 300);
    });
    state.observer.observe(document.body, { childList: true, subtree: true });

    document.addEventListener("click", onClickEnviar, true);
    pintarEstado();
    scan();
    // Red de seguridad mientras Studio carga en diferido. A diferencia de la
    // v1 no se apaga a los 2 minutos: el scroll infinito de comentarios sigue
    // trayendo filas nuevas mucho despues.
    let ciclosRed = 0;
    state.scanTimer2 = setInterval(() => {
      if (!state.active) return;
      ciclosRed++;
      // Cada ~30s se olvida lo ya marcado como procesado y se reescanea todo
      // desde cero. Sin esto, un nodo reciclado por la virtualizacion de
      // listas de Studio (scroll infinito de comentarios) para mostrar una
      // fila distinta se queda sin boton para siempre: el corte por
      // WeakSet en scan() lo descarta en la primera linea sin comprobar si
      // el boton sigue realmente presente (hallazgo de revision).
      if (ciclosRed % 12 === 0) { state.processed = new WeakSet(); state.ajenos = new WeakSet(); }
      vigilarVersion(ciclosRed);
      if (!chrome.runtime?.id) return;
      scan();
    }, 2500);
  }

  function releaseBusy() {
    state.busy = false;
    if (state.pendingDeactivate) {
      state.pendingDeactivate = false;
      deactivate();
    }
  }

  function deactivate() {
    state.active = false;
    log("Desactivado");
    // Si habia una cuenta atras en marcha, su promesa nunca resolveria y el
    // cerrojo state.busy quedaria bloqueado hasta recargar la pestaña.
    state.abort?.();
    state.observer?.disconnect();
    state.observer = null;
    clearTimeout(state.scanTimer);
    clearInterval(state.scanTimer2);
    document.querySelectorAll(`.${BTN_CLASS}, .yra2-panel, .yra2-toast, .yra2-countdown, .yra2-scam-tag, .yra2-saltado, #yra2-estado`).forEach((e) => e.remove());
    document.querySelectorAll(".yra2-scam-hit, .yra2-oculto").forEach((e) => e.classList.remove("yra2-scam-hit", "yra2-oculto"));
    document.removeEventListener("click", onClickEnviar, true);
    state.processed = new WeakSet();
  }

  /* ==========================================================================
     2. ESCANEO E INYECCION DEL BOTON
     ========================================================================== */

  function scan() {
    if (!state.active) return;
    try { quitarMarcasMovidas(); } catch { /* nada */ }

    // Campos de respuesta abiertos ahora mismo. Una fila que tenga uno abierto
    // se salta: su boton "Responder" visible es el de ENVIAR, no el de abrir,
    // y colgarle nuestro boton al lado seria un error.
    const openFields = visibleFields();

    repasarBotones();

    // Via principal: anclar en el boton nativo "Responder" de CADA comentario. Es el
    // ancla mas estable porque siempre existe y siempre esta en la barra de
    // acciones correcta. Desde la v2.11.0 tambien en las RESPUESTAS de un hilo: en el
    // DOM real cada comentario es un ytcp-comment y antes solo tenia boton el que abre
    // el hilo, asi que las replicas de los espectadores se quedaban sin contestar (49
    // hilos, auditoria del 22/12/2026) o se contestaba al comentario que no era.
    document.querySelectorAll("ytcp-button, button, tp-yt-paper-button").forEach((b) => {
      if (state.processed.has(b) || state.ajenos.has(b)) return;
      if (b.classList.contains(BTN_CLASS)) return;
      if (b.id === "submit-button") return;
      const t = txt(b).toLowerCase();
      const al = (b.getAttribute("aria-label") || "").trim().toLowerCase();
      if (!OPEN_TEXTS.includes(t) && !OPEN_TEXTS.includes(al)) { if (t || al) state.ajenos.add(b); return; }
      if (!isVisible(b)) return;
      if (b.closest("div[contenteditable='true']")) return;

      const row = unidadDe(b);
      if (!row) return;
      if (openFields.some((f) => row.contains(f))) return; // caja abierta: reintentar luego
      if (row.querySelector(`.${BTN_CLASS}`)) { state.processed.add(b); return; }

      // Solo damos el nodo por resuelto cuando hemos podido decidir de verdad.
      // Marcarlo antes hacia que una fila aun cargando se quedara sin boton
      // para siempre.
      const text = extractCommentText(row);
      if (!text) return;
      if (esPropio(autorDeFila(row))) return; // los comentarios de Sergi y de ACADI no se contestan

      const bar = b.parentElement;
      if (!bar) return;
      state.processed.add(b);
      injectButton(bar, row, b);
    });

    // Via secundaria: contenedores conocidos que aun no tengan boton.
    // La deduplicacion se hace SIEMPRE contra el hilo completo, nunca contra
    // el nodo: ytcp-comment-info y ytcp-comment-thread son el mismo comentario,
    // y la barra de acciones donde va el boton cuelga de la segunda, asi que
    // mirar solo dentro de la primera producia un boton duplicado por fila.
    // Con el DOM actual (ytcp-comment) no hace falta: basta la via principal.
    for (const sel of COMMENT_SELECTORS) {
      document.querySelectorAll(sel).forEach((node) => {
        if (state.processed.has(node)) return;
        if (node.closest("div[contenteditable='true']")) return;
        if (node.closest("ytcp-comment") || node.querySelector("ytcp-comment")) return;

        const row = findThreadRoot(node);
        if (!row) return;
        if (openFields.some((f) => row.contains(f))) return;
        if (row.querySelector(`.${BTN_CLASS}`)) { state.processed.add(node); return; }
        if (!extractCommentText(row)) return;
        if (esPropio(autorDeFila(row))) return;

        const opener = findOpenReplyButton(row);
        const bar = (opener && opener.parentElement) || findActionContainer(row);
        if (!bar) return;
        state.processed.add(node);
        node.setAttribute(MARK, "1");
        injectButton(bar, row, opener);
      });
    }
    repasarBotones();
  }

  // Studio recicla las cajas de la lista: el boton puede estar ahora en el comentario de otro. En cada pasada se pone al
  // dia lo que dice (pendiente o ya contestado), la etiqueta «⏭ No respondido» y se quita de los comentarios propios.
  function repasarBotones() {
    document.querySelectorAll(`.${BTN_CLASS}`).forEach((btn) => {
      if (btn.disabled) return; // flujo en marcha
      const row = unidadDe(btn);
      if (!row) return;
      const texto = extractCommentText(row);
      const autor = autorDeFila(row);
      if (esPropio(autor)) { btn.parentElement?.querySelector(":scope > .yra2-saltado")?.remove(); btn.remove(); return; }
      const label = yaContestado(row) ? LABEL_HECHO : LABEL_IDLE;
      if (btn.textContent !== label) btn.textContent = label;
      const s = texto ? state.saltados[claveDe(autor, texto)] : null;
      const tag = btn.parentElement?.querySelector(":scope > .yra2-saltado");
      if (!s) { tag?.remove(); return; }
      const dice = `⏭ No respondido: ${s.motivo}`;
      if (tag) { if (tag.textContent !== dice) tag.textContent = dice; return; }
      const el = document.createElement("span");
      el.className = "yra2-saltado";
      el.textContent = dice;
      btn.insertAdjacentElement("afterend", el);
    });
  }

  function injectButton(container, rowRoot, opener) {
    const btn = document.createElement("button");
    btn.className = BTN_CLASS;
    btn.type = "button";
    btn.textContent = LABEL_IDLE;
    btn.title = "Genera la respuesta y la publica tras verificarla";
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      runFlow(btn, rowRoot, opener);
    });
    container.appendChild(btn);
  }

  /* ==========================================================================
     3. LECTURA DE LA FILA
     ========================================================================== */

  // Sube hasta el contenedor de hilo. Rechaza candidatos demasiado grandes
  // para no acabar seleccionando la lista entera de comentarios: ese era el
  // camino por el que la v1 podia escribir en la fila equivocada.
  function findThreadRoot(el) {
    for (const tag of THREAD_TAGS) {
      const m = el.closest(tag);
      if (m) return m;
    }
    let n = el.parentElement;
    for (let i = 0; i < 12 && n; i++) {
      if (n === document.body) break;
      const h = n.offsetHeight || 0;
      if (h > 1600) break;
      const openers = [...n.querySelectorAll("ytcp-button, button")].filter((b) => {
        const t = txt(b).toLowerCase();
        return OPEN_TEXTS.includes(t) && !b.classList.contains(BTN_CLASS);
      });
      if (openers.length > 4) break;
      if (extractCommentText(n) && openers.length >= 1) return n;
      n = n.parentElement;
    }
    return el.parentElement || el;
  }

  /* ── Un comentario, su hilo y «el comentario del clic» (v2.11.0) ─────────
     DOM real de Studio, mirado el 23/12/2026: cada comentario (el que abre el
     hilo y cada respuesta) es un <ytcp-comment comment-id> con su autor
     (a#name), su fecha (#metadata), su texto (#content-text), su «Responder»,
     su ⋮ (#action-menu-button) y su caja (#reply-dialog-container); todos los
     del hilo cuelgan de un <ytcp-comment-thread>. La unidad con la que trabaja
     la extension es el ytcp-comment; si no existe (DOM antiguo), el hilo.

     Studio RECICLA las cajas al publicar y al llegar comentarios nuevos: la
     caja del boton pulsado puede ser, segundos despues, el comentario de otra
     persona. Por eso el comentario se captura en el clic (id, autor y texto) y
     se comprueba antes de abrir la caja, al abrirla y justo antes de enviar. */
  function unidadDe(el) {
    return el?.closest?.("ytcp-comment") || findThreadRoot(el);
  }

  function hiloDe(row) {
    return row?.closest?.("ytcp-comment-thread") || row;
  }

  // Los comentarios visibles del hilo de una fila, en orden: [{unit, el, texto, autor, canal}].
  function comentariosDelHilo(row) {
    const hilo = hiloDe(row);
    if (!hilo) return [];
    const reales = [...hilo.querySelectorAll("ytcp-comment")];
    const lista = reales.length
      ? reales.map((unit) => ({ unit, el: unit.querySelector(CT_SEL) }))
      : [...hilo.querySelectorAll(CT_SEL)].filter((el) => !esNuestro(el)).map((el, _, todos) => {
          let unit = el;
          while (unit.parentElement && unit !== hilo && !todos.some((x) => x !== el && unit.parentElement.contains(x))) unit = unit.parentElement;
          return { unit, el };
        });
    return lista.filter((x) => x.el && isVisible(x.el)).map(({ unit, el }) => {
      const autor = autorDeFila(unit);
      return { unit, el, texto: textWithEmoji(el) || txt(el), autor, canal: esCanal(autor) };
    });
  }

  function posicionEnHilo(row, lista) {
    const i = lista.findIndex((c) => c.unit === row);
    return i >= 0 ? i : 0; // DOM antiguo: la fila es el hilo entero, o sea su primer comentario
  }

  function yaContestado(row) {
    const lista = comentariosDelHilo(row);
    return contestadoEntre(lista, posicionEnHilo(row, lista), lista.length, getCommentId(row));
  }

  // ¿Hay una respuesta de Sergi PARA el comentario `yo` entre el y la posicion `fin` (sin incluirla)?
  function contestadoEntre(lista, yo, fin, id) {
    // Studio pone la respuesta al FINAL del hilo, aunque sea para el primero: no cuenta la que se sabe que era para otro
    // (la publico la extension, o empieza mencionando a otro). v2.11.1, visto en la ronda del 23/12/2026.
    return lista.slice(yo + 1, fin).some((c) => {
      if (!c.canal) return false;
      const destino = state.destinos[claveDestino(id, c.texto)];
      if (destino) return destino === id;
      const mencion = (/^[\s\u200b]*(@[^\s,;:]+)/u.exec(c.texto) || [])[1];
      return !mencion || !lista[yo]?.autor || mencion.startsWith(lista[yo].autor);
    });
  }

  function claveDestino(commentId, texto) {
    return `${String(commentId || "").split(".")[0]}|${norm(texto)}`.slice(0, 200);
  }

  function claveDe(autor, texto) {
    return `${autor || ""}|${norm(texto)}`.slice(0, 300);
  }

  function objetivoDe(row) {
    return { commentId: getCommentId(row), texto: extractCommentText(row) || "", autor: autorDeFila(row) };
  }

  function esObjetivo(row, o) {
    if (!row?.isConnected || !o) return false;
    const id = getCommentId(row);
    if (o.commentId && id && o.commentId !== id) return false;
    return norm(extractCommentText(row) || "") === norm(o.texto) && autorDeFila(row) === o.autor;
  }

  // La fila en la que esta AHORA el comentario del clic, o null si ya no se ve (o no se puede saber cual es).
  function filaObjetivo(o, preferida) {
    if (esObjetivo(preferida, o)) return preferida;
    const filas = [...document.querySelectorAll("ytcp-comment, ytcp-comment-thread")]
      .filter((f) => !(f.tagName === "YTCP-COMMENT-THREAD" && f.querySelector("ytcp-comment")) && isVisible(f) && esObjetivo(f, o));
    return filas.length === 1 ? filas[0] : null;
  }

  function fechaDeFila(row) {
    const meta = row?.querySelector?.("#metadata, [id*='published'], [class*='published']");
    const m = /(hace\s+(?:un[oa]?|\d+)\s+[a-zñáéíóú]+|fa\s+\d+\s+\p{L}+|\d+\s+\w+\s+ago)/iu.exec(meta ? txt(meta) : "");
    return m ? m[1].replace(/\s+/g, " ") : "";
  }

  // Lo que necesita la IA para saber a quien le habla el comentario: el que abre el hilo o el mencionado con @ (padre) y
  // hasta 8 comentarios mas del hilo, en orden. Solo lo que se ve en pantalla.
  function contextoDeFila(row, o) {
    const lista = comentariosDelHilo(row);
    const yo = posicionEnHilo(row, lista);
    const ficha = (c) => ({ autor: c.autor, texto: c.texto.slice(0, 500), canal: c.canal });
    let padre = null;
    if (yo > 0) {
      const mencion = (/^[\s\u200b]*(@[^\s,;:]+)/u.exec(o.texto) || [])[1]; // Studio pone un espacio invisible delante
      const antes = lista.slice(0, yo);
      padre = (mencion && [...antes].reverse().find((c) => c.autor && mencion.startsWith(c.autor))) || lista[0];
    }
    const hilo = lista.filter((c, i) => i !== yo && c !== padre && c.texto).slice(-8).map(ficha);
    return { autor: o.autor, commentId: o.commentId || "", padre: padre ? ficha(padre) : null, hilo, fechaComentario: fechaDeFila(row) };
  }

  // Texto de un comentario INCLUYENDO los emoticonos. Studio no pinta los
  // emoticonos como texto sino como <img alt="👏" src=".../emoji/..."> (caso
  // real, 19/10/2026: un comentario «👏👏👏» llegaba al modelo vacio -innerText
  // de una fila de imagenes es ""-, la busqueda generica cogia una etiqueta de
  // la interfaz como «2 suscriptores» y el modelo contestaba «Parece que no hay
  // comentario aqui :)»). Se recorren los nodos: texto tal cual, <img> por su
  // alt (si lo tiene), saltos de linea por <br> y bloques.
  function textWithEmoji(root) {
    let out = "";
    const walk = (n) => {
      if (n.nodeType === 3) { out += n.nodeValue; return; }
      if (n.nodeType !== 1) return;
      const tag = n.tagName;
      if (tag === "IMG") { out += n.getAttribute("alt") || ""; return; }
      if (tag === "BR") { out += "\n"; return; }
      if (tag === "SCRIPT" || tag === "STYLE") return;
      for (const c of n.childNodes) walk(c);
      if (tag === "P" || tag === "DIV") out += "\n";
    };
    walk(root);
    return out.replace(/ /g, " ").replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
  }

  function extractCommentText(node) {
    if (!node) return null;
    let conocidoVacio = false;
    for (const sel of TEXT_SELECTORS) {
      const el = node.querySelector(sel);
      if (el) {
        const t = textWithEmoji(el) || txt(el);
        // Cualquier texto no vacio encontrado por un selector CONOCIDO se
        // acepta tal cual (hallazgo de revision): el umbral de longitud >10
        // de la busqueda generica de mas abajo existe para evitar que un
        // recorrido ciego por todos los nodos hoja confunda una etiqueta de
        // la interfaz ("Me gusta", 9 caracteres) con el comentario real,
        // pero aqui el selector YA apunta al nodo correcto, asi que ese
        // mismo umbral solo servia para descartar comentarios reales de 1 a
        // 4 caracteres (":)", "+1", "Ok"...) y dejar la fila sin boton para
        // siempre, sin aviso ninguno.
        if (t.length > 0) return t;
        conocidoVacio = true;
      }
    }
    // Si el nodo del comentario existe pero no se le saca texto (p.ej. solo
    // imagenes sin alt), NO se cae en la busqueda generica: esa coge el texto
    // hoja mas largo de la fila, que es una etiqueta de la interfaz o el
    // titulo del video, y el modelo acabaria contestando a eso. Mejor abortar.
    if (conocidoVacio) return null;
    let best = "";
    node.querySelectorAll("*").forEach((el) => {
      if (el.children.length === 0) {
        const t = txt(el);
        if (t.length > best.length && t.length > 10 && t.length < 4000) best = t;
      }
    });
    return best || null;
  }

  function findActionContainer(node) {
    for (const sel of ACTION_SELECTORS) {
      const el = node.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  /* ── Identificacion del video de la fila ────────────────────────────────
     Caso real (19/10/2026): un comentario «top!» en el video «Asi los ricos
     ESCONDEN su bitcoin en una SOCIEDAD» se respondio con un parrafo sobre
     Ledger y ataques a la cadena de suministro: el tema de OTRO video del
     canal. Causa: getVideoId() y getVideoContext() subian hasta seis
     ancestros de la fila y se quedaban con el PRIMER thumbnail / titulo que
     encontraban en ese ambito. En la bandeja de comentarios del canal
     (Comunidad > Comentarios) el padre de una fila es la lista con TODAS las
     filas, asi que en cuanto la busqueda dentro de la propia fila fallaba
     (miniatura aun sin src por carga diferida, enlace sin renderizar, fila
     reciclada por la virtualizacion...) el "primer match" era la miniatura
     de la primera fila de la lista -normalmente el video mas reciente-, no
     la de este comentario. Transcripcion, titulo y respuesta salian de otro
     video, y ninguna salvaguarda lo detectaba porque todo era coherente
     entre si.

     Regla nueva: un ambito solo vale si no contiene ninguna otra fila de
     comentario y en el aparece UN unico video. Se empieza por la fila; solo
     se sube a un ancestro si ese ancestro no engloba otras filas. Si en un
     ambito aparecen dos videos distintos, es ambiguo y se devuelve null (sin
     transcripcion ni titulo: con requireTranscript activo eso pasa a
     revision, que es lo correcto). Los datos de pagina (URL, h1,
     document.title, descripcion) solo se usan en la pagina de comentarios
     de UN video (/video/<id>/comments), nunca en la bandeja del canal. */

  function videoIdFromUrl(h) {
    const s = String(h || "");
    const m =
      s.match(/\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})\//) ||
      s.match(/[?&]v=([A-Za-z0-9_-]{11})(?:[&#]|$)/) ||
      s.match(/[?&]video_id=([A-Za-z0-9_-]{11})(?:[&#]|$)/) ||
      s.match(/\/video\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/) ||
      s.match(/\/shorts\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/) ||
      s.match(/\/live\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/) ||
      s.match(/youtu\.be\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/);
    return m ? m[1] : null;
  }

  // Todos los videos distintos referenciados dentro de un ambito (miniaturas
  // de i.ytimg.com y enlaces a /video/, /watch?v=, /shorts/...).
  function videoIdsInScope(scope) {
    const ids = new Set();
    for (const img of scope.querySelectorAll("img")) {
      const id = videoIdFromUrl(img.getAttribute("src") || img.src || "");
      if (id) ids.add(id);
    }
    for (const a of scope.querySelectorAll("a[href]")) {
      // Un enlace pegado por el comentarista dentro de su comentario no dice
      // nada del video en el que esta el comentario: se ignora.
      if (a.closest(TEXT_SELECTORS.join(","))) continue;
      const id = videoIdFromUrl(a.href || a.getAttribute("href") || "");
      if (id) ids.add(id);
    }
    return ids;
  }

  // ¿Contiene este ambito alguna fila de comentario que no sea la nuestra?
  // Si la contiene, estamos ya en la lista: todo lo que haya ahi puede ser
  // de otro video y no se puede usar.
  function containsOtherRow(scope, rowRoot) {
    const propio = rowRoot.closest("ytcp-comment-thread") || rowRoot;
    const esAjeno = (el) => el !== propio && !propio.contains(el) && !el.contains(propio);
    const threads = scope.querySelectorAll("ytcp-comment-thread");
    if (threads.length) return [...threads].some(esAjeno);
    return [...scope.querySelectorAll(THREAD_TAGS.join(",") + ",[comment-id]")].some(esAjeno);
  }

  // Ambitos validos, de dentro hacia fuera: la fila y los ancestros que no
  // engloben otras filas (p.ej. un envoltorio que agrupe hilo + miniatura).
  function rowScopes(rowRoot) {
    const scopes = [];
    if (!rowRoot) return scopes;
    scopes.push(rowRoot);
    let a = rowRoot.parentElement;
    for (let i = 0; i < 6 && a && a !== document.body; i++) {
      if (containsOtherRow(a, rowRoot)) break;
      scopes.push(a);
      a = a.parentElement;
    }
    return scopes;
  }

  function titleInScope(scope) {
    for (const sel of ROW_VIDEO_TITLE_SELECTORS) {
      const el = scope.querySelector(sel);
      if (el) {
        const t = txt(el);
        if (t.length > 2 && t.length < 300) return t;
      }
    }
    return null;
  }

  // Pagina de comentarios de UN video (/video/<id>/comments o ?video_id=).
  // En la bandeja del canal devuelve null.
  function pageVideoId() {
    return videoIdFromUrl(location.href);
  }

  // Devuelve { videoId, title, description, source }. source: "fila",
  // "ancestro N", "pagina", "ambiguo" o "ninguno" (para el log).
  function getVideoInfo(rowRoot) {
    let videoId = null;
    let title = null;
    let source = "ninguno";
    let ambiguo = false;

    const scopes = rowScopes(rowRoot);
    for (let i = 0; i < scopes.length; i++) {
      const scope = scopes[i];
      const ids = videoIdsInScope(scope);
      if (ids.size > 1) { ambiguo = true; break; } // dos videos en el mismo ambito: no se puede saber cual
      if (!title) title = titleInScope(scope);
      if (ids.size === 1) {
        videoId = [...ids][0];
        source = i === 0 ? "fila" : `ancestro ${i}`;
        break;
      }
    }

    if (ambiguo) {
      return { videoId: null, title: null, description: null, source: "ambiguo" };
    }

    let description = null;
    const pageId = pageVideoId();
    if (pageId) {
      // Pagina de un solo video: todas las filas son de ese video, asi que
      // los datos de pagina son validos como respaldo.
      if (!videoId) { videoId = pageId; source = "pagina"; }
      if (!title) title = extractPageTitle();
      for (const sel of PAGE_DESCRIPTION_SELECTORS) {
        const el = document.querySelector(sel);
        if (el) {
          const t = txt(el);
          if (t.length > 10 && t.length < 1500) { description = t; break; }
        }
      }
    }
    return { videoId, title, description, source };
  }

  function extractPageTitle() {
    for (const sel of ["h1.ytcp-video-info", "ytcp-video-info h1", "#video-title", "h1[class*='title']", "h1"]) {
      const el = document.querySelector(sel);
      if (el) {
        const t = txt(el);
        if (t.length > 2 && t.length < 300) return t;
      }
    }
    return document.title.replace(/[-–|]?\s*YouTube Studio.*$/i, "").trim() || null;
  }

  function getCommentId(rowRoot) {
    if (!rowRoot) return null;
    const el = rowRoot.hasAttribute?.("comment-id") ? rowRoot : rowRoot.querySelector("[comment-id]");
    return el?.getAttribute("comment-id") || null;
  }

  /* ── Comentarios de reaccion (solo emoticonos o elogio corto) ───────────
     Criterio deliberadamente conservador: NUNCA es reaccion si contiene una
     pregunta, y solo lo es si, quitados los emoticonos y los signos, no
     queda nada o quedan como mucho ocho palabras y TODAS son de elogio o
     relleno conocido. «Gracias, pero ¿y en Andorra?» o «muy bueno aunque
     no estoy de acuerdo» van al modelo como siempre. */

  const REACCION_EMOJI_RE = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}‍️⃣]/gu;

  const VOCAB_REACCION = new Set((
    "top crack cracks grande grandisimo genial brutal gracias graciass muchas muchisimas mil " +
    "buenisimo buenisima excelente muy bueno buena buen bien gran video videos contenido " +
    "explicacion explicado explicar explicarlo compartir compartirlo ayudar ayuda ayudas " +
    "me encanta encanto gusta gusto bravo enhorabuena felicidades como siempre el la lo " +
    "los las un una de del por y e que mas mejor eres es sergi andres abogado cripto " +
    "maquina fenomeno tio bro capo genio idolo maestro master pro perfecto perfecta " +
    "increible espectacular impresionante tremendo fuego oro joya joyita calidad claro " +
    "clarisimo clarito entendido util utilisimo interesante interesantisimo info " +
    "informacion aporte aportazo buenas hola saludos abrazo abrazos fuerte apoyo apoyando " +
    "suscrito suscrita nuevo nueva sub like likes dale vamos sigue asi seguid seguir " +
    "adelante agradecido agradecida ok okey vale exacto totalmente acuerdo cierto verdad " +
    "razon tienes toda super nice good great thanks thank you awesome amazing love it " +
    "this max maximo respeto equipo trabajo trabajazo mucho muchisimo cada dia primero " +
    "primer first pin fijame crack top10 10 100 bestial brutalisimo bueno buenazo " +
    "curradisimo currado curro didactico claridad clarito sencillo facil entender " +
    "gracias por todo grande sergi abogado cripto gracies merci moltes molt molta bo bona ben grac thx " +
    "un saludo saludo hey buenos dias tardes noches"
  ).split(/\s+/));

  function esComentarioDeReaccion(text) {
    const raw = String(text || "").trim();
    if (!raw) return false;
    if (/[?¿]/.test(raw)) return false; // una pregunta nunca es una reaccion
    const sinEmoji = raw.replace(REACCION_EMOJI_RE, "");
    const plano = sinEmoji.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
    const tokens = plano.split(/[^a-z0-9]+/).filter(Boolean);
    if (!tokens.length) return true; // solo emoticonos (o solo signos)
    if (tokens.length > 8) return false;
    return tokens.every((t) => VOCAB_REACCION.has(t) || /^(j[aeiou]){2,}j?$/.test(t) || /^(xd|lol|wow|uff|olee?)$/.test(t));
  }

  /* ── Elogios y saludos variados (v2.11.0) ────────────────────────────────
     Sergi (22/12/2026): «Variar con tus fórmulas». Antes todo elogio llevaba
     el mismo 🤙. Son formulas suyas de verdad; nunca se repite la ultima usada
     ni la ultima de ese video. «emoji» = el emoticono configurado en el popup.
     Para añadir una, a la lista. */
  const FORMULAS = {
    emoticonos: ["emoji", ":)"],
    gracias: ["A ti! :)", "Gracias a ti! :)", "Muchas gracias a ti!", "emoji"],
    saludo: ["Un saludo! :)", "Saludos! :)", "Abrazo! :)"],
    elogio: ["Muchas gracias! :)", "Gracias! :)", "Me alegro que te haya gustado!", "Gracias por el apoyo :)", "emoji"],
    ingles: ["Thanks! :)", "emoji"],
    catalan: ["Gràcies! :)", "emoji"],
  };

  function tipoDeReaccion(texto) {
    const p = String(texto || "").replace(REACCION_EMOJI_RE, " ").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const hay = (re) => re.test(` ${p.replace(/[^a-z0-9]+/g, " ")} `);
    if (!/[a-z0-9]/.test(p)) return "emoticonos";
    if (hay(/ (gracies|merci|molt|moltes|molta) /)) return "catalan";
    if (hay(/ (thanks|thank|thx|great|awesome|amazing|love|nice|good) /) && !hay(/ (gracias|muy|buen|bueno|sigue|que) /)) return "ingles";
    if (hay(/ (gracias+|grac|agradecid[oa]) /)) return "gracias";
    if (hay(/ (hola|saludos?|abrazos?|buenas|buenos dias) /) && !hay(/ (video|top|crack|grande|genial|excelente|bueno|buen) /)) return "saludo";
    return "elogio";
  }

  async function formulaPara(texto, videoId) {
    const emoji = String(state.cfg.emojiReplyText || "").trim() || DEFAULTS.emojiReplyText;
    const opciones = FORMULAS[tipoDeReaccion(texto)].map((f) => (f === "emoji" ? emoji : f));
    const { yraFormulas } = await leerLocal({ yraFormulas: { porVideo: {}, ultima: "", n: 0 } });
    const mem = { porVideo: {}, ultima: "", n: 0, ...(yraFormulas || {}) };
    const giro = opciones.map((_, i) => opciones[(mem.n + i) % opciones.length]);
    const elegida = giro.find((f) => f !== mem.ultima && f !== mem.porVideo[videoId || "-"]) || giro.find((f) => f !== mem.ultima) || giro[0];
    return { formula: elegida, recordar: () => {
      mem.porVideo[videoId || "-"] = elegida;
      const ids = Object.keys(mem.porVideo);
      if (ids.length > 200) for (const id of ids.slice(0, ids.length - 200)) delete mem.porVideo[id];
      mem.ultima = elegida;
      mem.n = (Number(mem.n) || 0) + 1;
      guardarLocal({ yraFormulas: mem });
    } };
  }

  /* ── «⏭ No respondido» (v2.11.0) ─────────────────────────────────────────
     Sergi (22/12/2026): «Sí, y si duda no contesta». Si la IA no tiene claro a
     quien le habla el comentario, no se publica nada: la fila se marca y queda
     en yraSaltados para la lista del final de la ronda. */
  function guardarSaltado(o, motivo) {
    state.saltados[claveDe(o.autor, o.texto)] = { autor: o.autor, texto: norm(o.texto).slice(0, 160), motivo: String(motivo || "").slice(0, 140), fecha: new Date().toISOString() };
    const claves = Object.keys(state.saltados);
    if (claves.length > 300) for (const k of claves.slice(0, claves.length - 300)) delete state.saltados[k];
    guardarLocal({ yraSaltados: state.saltados });
    pintarEstado();
  }

  function olvidarSaltado(o) {
    const k = claveDe(o.autor, o.texto);
    if (!state.saltados[k]) return;
    delete state.saltados[k];
    guardarLocal({ yraSaltados: state.saltados });
    pintarEstado();
  }

  /* ==========================================================================
     4. FLUJO PRINCIPAL  —  un clic
     ========================================================================== */

  async function runFlow(btn, rowRootAtInject, openerAtInject) {
    // El comentario del clic se captura AHORA, antes de esperar nada: es el que Sergi (o la ronda) tenia delante.
    let row = btn.isConnected ? unidadDe(btn) : rowRootAtInject;
    const objetivo = objetivoDe(row);

    if (state.enCola || (state.busy && !state.ocultando)) {
      toast("Hay una respuesta en curso. Espera a que termine.", "warn");
      return;
    }
    const setLabel = (s) => { btn.textContent = s; };
    btn.disabled = true;
    if (state.busy) {
      // La limpieza esta ocultando comentarios (menus abiertos): se le pide que pare y se espera.
      state.enCola = true;
      setLabel("Espera…");
      await waitFor(() => !state.busy, { timeout: 30000, interval: 150 });
      state.enCola = false;
      if (state.busy) {
        btn.disabled = false;
        setLabel(LABEL_IDLE);
        toast("La limpieza de comentarios no ha terminado. Vuelve a pulsar.", "warn");
        return;
      }
    }
    state.busy = true;
    const done = () => { releaseBusy(); btn.disabled = false; setLabel(LABEL_IDLE); try { repasarBotones(); } catch { /* nada */ } };

    try {
      setLabel("Leyendo…");
      const commentText = objetivo.texto;
      if (!commentText) return abortFlow(row, "No se ha podido leer el texto del comentario.");
      if (esPropio(objetivo.autor)) return abortFlow(row, "Este comentario es tuyo: no se contesta.");

      state.cfg = await getSettings();
      // No se pide la key real aqui (ver DEFAULTS: apiKey no esta incluida
      // a proposito). Solo se comprueba su presencia via mensaje, que el
      // service worker resuelve sin revelar el valor al content script.
      const keyCheck = await send({ type: "HAS_API_KEY" });
      if (!keyCheck?.has) {
        return abortFlow(row, "Falta la API key. Abre el icono de la extension y guardala.");
      }

      /* ---- Salvaguarda 1: ninguna otra caja de respuesta abierta ----------
         Es la condicion que hace identificable, sin ambiguedad, cual es el
         campo que se abre despues. Sin esto no hay forma segura de garantizar
         que escribimos en la fila correcta.                                */
      if (visibleFields().length) {
        setLabel("Cerrando…");
        const { conTexto } = await closeOpenBoxes();
        if (visibleFields().length) {
          return abortFlow(
            row,
            conTexto
              ? "Hay un cuadro de respuesta abierto con texto escrito. Enviala o descartala y vuelve a pulsar."
              : "Hay un cuadro de respuesta abierto que no se ha podido cerrar. Cierralo y vuelve a pulsar."
          );
        }
      }

      row = filaObjetivo(objetivo, row);
      if (!row) return abortFlow(null, MSG_MOVIDA);

      /* ---- Contexto del video y del hilo ---------------------------------- */
      const { videoId, title: videoTitle, description: videoDescription, source: videoSource } = getVideoInfo(row);
      const contexto = contextoDeFila(row, objetivo);
      const ficha = { comentario: commentText, autor: objetivo.autor, video_id: videoId, video_titulo: videoTitle,
        respondido_a: objetivo.commentId || "" };

      /* ---- Comentario de reaccion: se responde con una formula corta ------
         Un «top!», «👏👏👏» o «grande Sergi» no pide una respuesta
         argumentada. Pedirsela al modelo produce texto inventado sobre el
         video (caso real: a un «top!» se le contesto un parrafo sobre
         Ledger). Se contesta con una formula de Sergi, sin transcripcion
         ni API. El modo revision y la cuenta atras se respetan igual. */
      if (state.cfg.emojiReply !== false && esComentarioDeReaccion(commentText)) {
        const { formula, recordar } = await formulaPara(commentText, videoId);
        log("Comentario de reaccion: se responde con una formula", { commentId: objetivo.commentId, commentText, formula });
        const metaReaccion = { videoTitle, transcript: { ok: false }, objetivo, ficha, reaccion: true };
        if (state.cfg.mode !== "auto") {
          showPanel(row, btn, formula, { ...metaReaccion, reasons: ["modo revision activado"] });
          return;
        }
        const resF = await publish(btn, row, openerAtInject, formula, setLabel, objetivo);
        if (!resF.ok) return sinPublicar(resF, row, btn, formula, metaReaccion);
        recordar();
        toast("Respuesta publicada.", "ok");
        guardarRespuesta({ ...ficha, respuesta_ia: formula, respuesta_final: formula, tipo: "ia" });
        olvidarSaltado(objetivo);
        if (state.cfg.likeOnPublish) likeComment(filaObjetivo(objetivo, resF.row));
        return;
      }

      setLabel("Transcripcion…");
      const tr = videoId
        ? await send({ type: "FETCH_TRANSCRIPT", payload: { videoId } }, 45000)   // motor (hasta 25 s) + navegador (12 s)
        : { ok: false, reason: videoSource === "ambiguo"
            ? "no se ha podido identificar el video de esta fila sin ambiguedad"
            : "no se ha podido identificar el video de esta fila" };

      log("Contexto", { videoId, videoSource, commentId: objetivo.commentId, autor: objetivo.autor, hilo: contexto.hilo.length, videoTitle,
        transcript: tr.ok ? `${tr.text.length} car. (${tr.source})` : `NO — ${tr.reason}` });

      /* ---- Generacion ---------------------------------------------------- */
      const payload = { commentText, videoId, videoTitle, videoDescription, transcript: tr.ok ? tr.text : null, ...contexto };
      const generar = (extra = {}) => send({ type: "GENERATE_REPLY", payload: { ...payload, ...extra } }, GEN_REPLY_TIMEOUT_MS);
      const saltar = (motivo) => {
        log("No se contesta:", motivo);
        guardarSaltado(objetivo, motivo);
        toast(`⏭ No respondido (${objetivo.autor || "espectador"}): ${motivo}`, "warn");
      };
      setLabel("Generando…");
      const gen = await generar();
      if (!gen || !gen.ok) {
        return abortFlow(filaObjetivo(objetivo, row), gen?.error || "Error de conexion con la API.");
      }
      if (gen.saltar) return saltar(gen.motivo);

      /* ---- Salvaguarda 2: control de calidad del texto generado ---------- */
      const fuentes = [commentText, tr.ok ? tr.text : "", contexto.padre?.texto || "", ...contexto.hilo.map((h) => h.texto)].join("\n");
      const vetar = (t) => vetReply(t, commentText, fuentes);
      let vet = vetar(gen.reply);

      /* Reintento automatico cuando el modelo repite literalmente fragmentos
         del prompt (encabezados como "COMENTARIO A RESPONDER"). No es un
         problema de longitud -acortar no lo arregla-, asi que se regenera
         desde cero con un aviso explicito de evitarlo, antes de rendirse al
         panel de revision con el motivo "fuga del prompt" como si no hubiera
         nada que hacer salvo intervencion manual. Caso real: se detectaba
         bien pero interrumpia siempre a la primera (ver TRASPASO.md).    */
      const MAX_INTENTOS_FUGA = 2;
      for (let intento = 1; vet.issues.includes("fuga del prompt") && intento <= MAX_INTENTOS_FUGA; intento++) {
        log(`Fuga de prompt detectada; regenerando sin fuga (${intento}/${MAX_INTENTOS_FUGA})`);
        setLabel(`Regenerando (${intento})…`);
        const genFix = await generar({ evitarFuga: true });
        if (!genFix || !genFix.ok) break; // sin regeneracion posible: se sigue con la ultima version valida
        if (genFix.saltar) return saltar(genFix.motivo);
        vet = vetar(genFix.reply);
      }

      /* «Solo prudente» (decision de Sergi del 22/12/2026): un articulo, un porcentaje o un «en tu caso» que no salga del
         video ni del hilo se lo ha inventado la IA. Un intento mas sin ese dato y, si insiste, no se contesta. */
      if (vet.sinFuente.length) {
        log("Datos que no salen del video:", vet.sinFuente);
        setLabel("Regenerando…");
        const genDato = await generar({ evitarDatos: vet.sinFuente });
        if (genDato?.ok && genDato.saltar) return saltar(genDato.motivo);
        if (genDato?.ok) vet = vetar(genDato.reply);
        if (vet.sinFuente.length) return saltar(`la IA daba datos que no salen del vídeo (${vet.sinFuente.join(", ")})`);
      }

      if (vet.fatal) return abortFlow(filaObjetivo(objetivo, row), `Respuesta descartada: ${vet.issues.join("; ")}.`);

      /* Reintento automatico de acortado. Antes, exceder el tope de longitud
         interrumpia siempre con el panel de revision a la primera, pidiendo
         intervencion manual por un motivo que el propio sistema puede
         intentar arreglar solo. Si las UNICAS incidencias son de longitud
         (nunca si hay fuga de prompt, muletilla u otro problema de fondo:
         SOLO_LONGITUD exige que TODAS lo sean), se reintenta con una
         instruccion reforzada de brevedad antes de rendirse.           */
      const SOLO_LONGITUD = /muy larga|desproporcionada/;
      const esSoloLongitud = (issues) => issues.length > 0 && issues.every((i) => SOLO_LONGITUD.test(i));
      const MAX_INTENTOS_ACORTAR = 2;

      for (let intento = 1; esSoloLongitud(vet.issues) && intento <= MAX_INTENTOS_ACORTAR; intento++) {
        log(`Respuesta demasiado larga (${vet.text.length} car.); reintentando mas breve (${intento}/${MAX_INTENTOS_ACORTAR})`);
        setLabel(`Acortando (${intento})…`);
        const gen2 = await generar({ acortar: { prevLength: vet.text.length, maxAllowed: topeDeLongitud(commentText) } });
        if (!gen2 || !gen2.ok) break; // sin regeneracion posible: se sigue con la ultima version valida
        if (gen2.saltar) return saltar(gen2.motivo);
        const vet2 = vetar(gen2.reply);
        if (vet2.fatal) return abortFlow(filaObjetivo(objetivo, row), `Respuesta descartada: ${vet2.issues.join("; ")}.`);
        vet = vet2;
      }
      if (vet.sinFuente.length) return saltar(`la IA daba datos que no salen del vídeo (${vet.sinFuente.join(", ")})`);

      const reasons = [];
      if (state.cfg.mode !== "auto") reasons.push("modo revision activado");
      if (vet.issues.length) reasons.push(vet.issues.join("; "));
      if (state.cfg.requireTranscript && !tr.ok) reasons.push(`sin transcripcion (${tr.reason})`);

      const meta = { videoTitle, transcript: tr, objetivo, ficha, payload, fuentes };
      row = filaObjetivo(objetivo, row);
      if (reasons.length) {
        log("No se autopublica:", reasons);
        showPanel(row || hiloDe(btn) || document.body, btn, vet.text, { ...meta, reasons });
        return;
      }

      /* ---- Automatizacion verificada ------------------------------------- */
      const res = await publish(btn, row, openerAtInject, vet.text, setLabel, objetivo);
      if (!res.ok) return sinPublicar(res, row, btn, vet.text, meta);
      toast("Respuesta publicada.", "ok");
      guardarRespuesta({ ...ficha, respuesta_ia: vet.text, respuesta_final: vet.text, tipo: "ia" });
      olvidarSaltado(objetivo);
      if (state.cfg.likeOnPublish) likeComment(filaObjetivo(objetivo, res.row));
    } catch (err) {
      warn(err);
      abortFlow(row, `Error inesperado: ${err.message}`);
    } finally {
      done();
      // Limpieza automatica de estafas y hate (v2.5.0): despues de cada «Responder con IA», si no hay un panel abierto ni
      // nadie escribiendo (v2.11.0: antes corria tambien con el panel de revision delante).
      setTimeout(() => { if (puedeLimpiarSolo()) limpiezaAutomatica(); }, 200);
    }
  }

  // publish() ha dicho que no. Segun el motivo: la lista se ha movido o no se sabe si ha salido → solo aviso (un panel con
  // «Publicar» ahi es como se publicaba dos veces, o en el comentario de otro); lo demas → panel con el texto.
  function sinPublicar(res, row, btn, texto, meta) {
    if (res.movida || res.incierto) return abortFlow(filaObjetivo(meta.objetivo, row), res.error);
    showPanel(filaObjetivo(meta.objetivo, row) || row || document.body, btn, texto, { ...meta, reasons: [res.error] });
    return res;
  }

  function abortFlow(row, message) {
    warn("ABORTADO —", message);
    if (row?.isConnected) inlineMessage(row, message, "error");
    toast(message, "err");
    return { ok: false, error: message };
  }

  /* ==========================================================================
     5. PUBLICACION VERIFICADA
     ========================================================================== */

  // Mientras publica la extension, el clic en el boton de enviar de Studio es nuestro: la captura de respuestas escritas
  // a mano (onClickEnviar) no debe contarlo.
  async function publish(...args) {
    state.publicando = true;
    try { return await publishInner(...args); } finally { state.publicando = false; }
  }

  async function publishInner(btn, row, openerAtInject, text, setLabel, objetivo) {
    await esperarCalma(300, 2500); // que la lista deje de moverse antes de tocar nada
    row = filaObjetivo(objetivo, row);
    if (!row) return { ok: false, movida: true, error: MSG_MOVIDA };
    log("Publicando en fila", row.tagName, "· texto de", text.length, "caracteres");

    /* ---- Paso 1: conseguir el campo de respuesta de ESTA fila ------------ */
    let field = null;
    let opener = null;
    const abiertos = visibleFields();
    const abiertosEnFila = abiertos.filter((f) => row.contains(f));

    if (abiertos.length === 1 && abiertosEnFila.length === 1) {
      // Reintento desde el panel: la caja de esta fila ya esta abierta.
      field = abiertosEnFila[0];
      log("Reutilizando la caja ya abierta de esta fila");
    } else if (abiertos.length) {
      return { ok: false, error: "Hay cuadros de respuesta abiertos en la pagina. Cierralos y vuelve a intentarlo." };
    } else {
      setLabel("Abriendo…");
      // El «Responder» tiene que ser el de ESTE comentario: el que se guardo al poner el boton puede estar ahora en otro.
      opener = (openerAtInject && row.contains(openerAtInject) && isVisible(openerAtInject))
        ? openerAtInject
        : findOpenReplyButton(row);

      if (!opener) return { ok: false, error: "No se encuentra el boton Responder de esta fila." };

      const before = new Set(visibleFields());
      realClick(opener);

      /* ---- Paso 2: esperar a que aparezca un campo NUEVO -----------------
         No usamos un sleep fijo (la v1 esperaba 1200 ms a ciegas) ni cogemos
         "el ultimo contenteditable visible". Identificamos el campo por
         diferencia: el que no existia antes del clic.                      */
      setLabel("Esperando caja…");
      let ultimo = { nuevos: 0, dentro: 0 };
      field = await waitFor(() => {
        const nuevos = visibleFields().filter((f) => !before.has(f));
        const dentro = nuevos.filter((f) => row.contains(f));
        ultimo = { nuevos: nuevos.length, dentro: dentro.length };
        if (!nuevos.length) return null;
        // Varios contenteditable dentro de la caja es normal en Studio (el de
        // texto y el de menciones). La v2.1.0 devolvia null en ese caso y se
        // quedaba esperando para siempre; ahora elegimos el bueno.
        // Solo vale un campo DENTRO de este comentario (v2.11.0: antes se aceptaba
        // uno de fuera si no habia ninguno abierto).
        return dentro.length ? pickBestField(dentro) : null;
      }, { timeout: 8000, interval: 120 });

      if (!field) {
        warn("No se ha identificado el campo.", {
          filaConectada: row.isConnected,
          camposNuevos: ultimo.nuevos,
          dentroDeLaFila: ultimo.dentro,
          habiaAntes: before.size,
          opener: opener.tagName + (opener.id ? "#" + opener.id : ""),
        });
        return {
          ok: false,
          error: ultimo.nuevos
            ? "La caja se ha abierto pero fuera de esta fila. No se escribe nada por seguridad."
            : "Al pulsar Responder no se ha abierto ningun cuadro de respuesta.",
        };
      }
    }
    log("Campo identificado", field);
    if (!esObjetivo(row, objetivo)) { await cancelarCaja(field); return { ok: false, movida: true, error: MSG_MOVIDA }; }

    /* ---- Paso 3: localizar el boton de enviar y su estado PREVIO ---------
       Guardar si ya estaba habilitado antes de escribir es lo que permite
       usar "se ha habilitado" como prueba de que Angular ha registrado el
       texto. Si ya estaba habilitado, esa prueba no sirve y lo decimos.   */
    let submit = findSubmitButton(field, opener, row);
    const submitWasEnabled = submit ? !isDisabled(submit) : null;

    /* ---- Paso 4: insertar y VERIFICAR el contenido ------------------------ */
    setLabel("Escribiendo…");
    const method = await insertText(field, text);
    state.textoIA = { field, texto: text }; // si la publicacion se aborta y Sergi la retoca y envia a mano: «editada»
    if (!method) {
      return { ok: false, error: "El texto no se ha podido escribir en el cuadro. Lo tienes en el portapapeles." };
    }
    log("Texto insertado via", method);

    /* ---- Paso 5: confirmar que el framework lo ha registrado ------------- */
    if (!submit) submit = findSubmitButton(field, opener, row);
    if (!submit) {
      return { ok: false, error: "No se encuentra el boton de enviar. El texto ya esta escrito: pulsalo tu." };
    }

    if (submitWasEnabled === false) {
      setLabel("Verificando…");
      const enabled = await waitFor(() => !isDisabled(submit), { timeout: 5000, interval: 100 });
      if (!enabled) {
        return { ok: false, error: "El boton de enviar sigue deshabilitado: YouTube no ha registrado el texto. Revisalo y envia tu." };
      }
      log("Boton de enviar habilitado — texto registrado por Angular");
    } else {
      log("El boton de enviar ya estaba habilitado; la verificacion se apoya solo en el contenido del campo");
    }

    // Ultima relectura antes del punto de no retorno.
    if (!contentMatches(field, text)) {
      return { ok: false, error: "El contenido del cuadro ha cambiado justo antes de enviar. No se ha publicado." };
    }

    /* ---- Paso 6: ventana de escape --------------------------------------- */
    const secs = Number(state.cfg.countdown) || 0;
    if (secs > 0) {
      setLabel("Publicando…");
      const verdict = await countdownOverlay(secs, text);
      if (verdict === "cancel") {
        return { ok: false, error: "Cancelado por ti. El texto sigue en el cuadro." };
      }
      if (verdict === "edit") {
        field.focus();
        return { ok: false, error: "En edicion. Revisa el texto y pulsa Responder tu." };
      }
    }

    /* ---- Paso 7: enviar y confirmar -------------------------------------- */
    // Si la pagina ha cambiado durante la cuenta atras (navegacion real, no
    // el aplazamiento de deactivate() de mas arriba), campo y fila ya no
    // estan conectados: publicar ahora seria un clic a ciegas sobre un nodo
    // fantasma, y el chequeo de "desaparecido" de abajo lo daria por bueno
    // sin haberse enviado nada.
    if (!row.isConnected || !field.isConnected) {
      return { ok: false, movida: true, error: "La pagina ha cambiado justo antes de enviar. No se ha publicado." };
    }
    if (!esObjetivo(row, objetivo) || !row.contains(field)) {
      await cancelarCaja(field);
      return { ok: false, movida: true, error: MSG_MOVIDA };
    }
    if (isDisabled(submit)) {
      return { ok: false, error: "El boton de enviar se ha deshabilitado antes de pulsarlo. No se ha publicado." };
    }
    /* Relectura FINAL, justo antes del clic. La "ultima relectura" de mas
       arriba se hace ANTES de abrir la ventana de escape (paso 6), y esa
       ventana deja el campo real de Studio perfectamente editable durante
       varios segundos (no se bloquea ni se le quita el foco salvo que el
       usuario pulse "Editar" o "Cancelar"). Sin esta segunda comprobacion,
       un cambio de contenido durante la cuenta atras -edicion manual,
       repintado de Angular, lo que sea- se publicaria sin haber sido
       verificado ni mostrado en la cuenta atras: el punto de no retorno
       real es este clic, no la relectura de antes del countdown.          */
    if (!contentMatches(field, text)) {
      return { ok: false, error: "El contenido del cuadro ha cambiado durante la cuenta atras. No se ha publicado." };
    }
    const misRespuestas = () => comentariosDelHilo(row).filter((c) => c.canal && norm(c.texto) === norm(text)).length;
    const antes = misRespuestas();
    realClick(submit);

    /* La confirmacion exige DOS señales, no una (hipotesis H1 del traspaso:
       era la causa mas probable de "desaparece la ventana y no pasa nada").
       Con una sola señal -solo el campo, como en 2.2.1- un cierre del cuadro
       por cualquier motivo ajeno al envio (cancelacion, repintado de
       Angular) se confundia con una publicacion real y el panel se cerraba
       sin haber publicado nada. Exigir tambien que el boton de enviar se
       haya deshabilitado, desconectado u ocultado descarta ese falso
       positivo salvo que ambas señales cambien exactamente a la vez.      */
    const enviado = () => {
      const fieldGone = !field.isConnected || !isVisible(field) || norm(fieldText(field)) === "";
      const submitGone = !submit.isConnected || !isVisible(submit) || isDisabled(submit);
      return (fieldGone && submitGone) || (row.isConnected && misRespuestas() > antes) ? true : null;
    };
    // Studio saturado puede tardar mas de 6 s en cerrar la caja (caso real de la auditoria: se daba por fallido, se
    // ofrecia «Publicar» y la respuesta ya habia salido). Se sigue mirando hasta 30 s y, si no se sabe, se dice.
    let sent = await waitFor(enviado, { timeout: 6000, interval: 150 });
    if (!sent) { setLabel("Confirmando…"); sent = await waitFor(enviado, { timeout: CONFIRMAR_MS, interval: 250 }); }
    if (!sent) return { ok: false, incierto: true, error: MSG_INCIERTO };
    return { ok: true, row };
  }

  // Cierra sin enviar una caja que ha abierto la extension.
  async function cancelarCaja(field) {
    try {
      let n = field?.parentElement;
      for (let i = 0; i < 10 && n; i++, n = n.parentElement) {
        const c = [...n.querySelectorAll("ytcp-button, button")].find((b) => !esNuestro(b) && isVisible(b) && CANCEL_TEXTS.includes(txt(b).toLowerCase()));
        if (c) { realClick(c); break; }
        if (n.matches("ytcp-comment, ytcp-comment-thread")) break;
      }
      await sleep(250);
    } catch (e) { warn("cancelar caja:", e.message); }
  }

  /* ==========================================================================
     5bis. "ME GUSTA" AL COMENTARIO TRAS PUBLICAR
     ----------------------------------------------------------------------------
     A diferencia de publish(), esto es "best effort": no hay selector real
     verificado (nadie ha tenido acceso al DOM de Studio con el diagnostico
     ampliado todavia — ver diagnostico-dom.js, seccion 6). Si no se encuentra
     un boton con el que se tenga confianza razonable, se omite en silencio.
     Nunca debe poder hacer fallar ni deshacer una publicacion ya confirmada:
     se llama siempre DESPUES de que publish() ha devuelto ok:true, envuelto
     en try/catch, y su resultado no se propaga como error.               */
  const LIKE_WORDS = ["me gusta", "like"];
  // "quitar"/"unlike"/"ya no" van ANTES que LIKE_WORDS en la comprobacion de
  // abajo: sin esto, el boton para DESHACER un "me gusta" ya dado (su texto
  // tambien contiene la palabra "like"/"me gusta") se confundiria con el de
  // darlo, y likeComment() lo quitaria en vez de darlo si Studio lo etiqueta
  // asi (no verificado: el aria-pressed que se usa mas abajo tampoco lo esta).
  const LIKE_EXCLUDE = [
    "no me gusta", "dislike", "corazon", "corazón", "heart",
    "quitar me gusta", "quitar \"me gusta\"", "unlike", "ya no me gusta", "remove like",
    "responder", "reply", "respondre", "cancelar", "cancel",
    "mas opciones", "more options", "publicar", "comentar", "comment",
  ];

  async function likeComment(row) {
    if (!row?.isConnected) return false;
    try {
      const cands = [...row.querySelectorAll(
        "ytcp-icon-button, tp-yt-paper-icon-button, ytcp-button, button, tp-yt-paper-button"
      )].filter((b) => isVisible(b) && !esNuestro(b));

      const btn = cands.find((b) => {
        const label = ((b.getAttribute("aria-label") || "").trim() || txt(b)).toLowerCase();
        if (!label) return false;
        if (LIKE_EXCLUDE.some((w) => label.includes(w))) return false;
        if (b.getAttribute("aria-pressed") === "true") return false; // ya estaba marcado
        return LIKE_WORDS.some((w) => label.includes(w));
      });

      if (!btn) {
        log("Dar 'me gusta': no se ha identificado el boton con confianza suficiente. Se omite.");
        return false;
      }
      realClick(btn);
      log("Dar 'me gusta' al comentario: clic emitido.");
      return true;
    } catch (e) {
      warn("Dar 'me gusta' ha fallado (no afecta a la respuesta ya publicada):", e.message);
      return false;
    }
  }

  /* ==========================================================================
     6. PRIMITIVAS DE DOM
     ========================================================================== */

  function visibleFields(root = document) {
    const out = new Set();
    root.querySelectorAll(FIELD_SELECTOR).forEach((f) => {
      // Solo cajas DENTRO de un comentario: la de «Añade un comentario» de la pagina de un video no es una respuesta y
      // contarla dejaba la extension bloqueada (v2.11.0).
      if (f.closest(EN_HILO) && isVisible(f) && !esNuestro(f)) out.add(f);
    });
    return [...out];
  }

  // Cualquier elemento de la propia extension queda fuera de las busquedas.
  function esNuestro(el) {
    return !!el.closest?.(".yra2-panel, .yra2-countdown, .yra2-toast, .yra2-scam-tag, .yra2-saltado, #yra2-estado") || el.classList?.contains(BTN_CLASS);
  }

  // El campo real de Studio (confirmado con diagnostico-dom.js) es un
  // <textarea>: su contenido vive en .value, no en .innerText/.textContent
  // (que en un <textarea> reflejan el HTML inicial, no lo que el usuario ha
  // escrito). Si en algun otro dialogo Studio usa contenteditable, se sigue
  // leyendo por innerText como hasta ahora.
  function fieldText(field) {
    if (!field) return "";
    if (field.tagName === "TEXTAREA") return field.value || "";
    return field.innerText || field.textContent || "";
  }

  /* Clic completo. YouTube Studio usa componentes tipo ytcp-button que en
     muchos casos reaccionan a eventos de puntero (gestos), no al click suelto.
     Un .click() a pelo puede no abrir nada. Emitimos la secuencia de puntero y
     raton y despues UN solo click nativo: nunca dos, para que no exista riesgo
     de doble publicacion. */
  function realClick(el) {
    const target = el.querySelector?.("button:not([disabled])") || el;
    const r = target.getBoundingClientRect();
    const o = {
      bubbles: true, cancelable: true, composed: true, view: window,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
      button: 0, buttons: 1, pointerId: 1, isPrimary: true, pointerType: "mouse",
    };
    try { target.dispatchEvent(new PointerEvent("pointerdown", o)); } catch (e) {}
    try { target.dispatchEvent(new MouseEvent("mousedown", o)); } catch (e) {}
    try { target.focus(); } catch (e) {}
    try { target.dispatchEvent(new PointerEvent("pointerup", { ...o, buttons: 0 })); } catch (e) {}
    try { target.dispatchEvent(new MouseEvent("mouseup", { ...o, buttons: 0 })); } catch (e) {}
    target.click();
  }

  // De varios campos candidatos, el que de verdad es la caja de texto.
  function pickBestField(cands) {
    const vivos = cands.filter((f) => !f.closest("[aria-hidden='true']"));
    const pool = vivos.length ? vivos : cands;
    const root = pool.find((f) => f.id === "contenteditable-root");
    if (root) return root;
    const area = (e) => { const r = e.getBoundingClientRect(); return r.width * r.height; };
    return [...pool].sort((a, b) => area(b) - area(a))[0];
  }

  function findOpenReplyButton(scope) {
    const search = (r) => {
      const cands = [...r.querySelectorAll("ytcp-button, button, tp-yt-paper-button")].filter((b) => {
        if (esNuestro(b)) return false;
        if (!isVisible(b)) return false;
        if (isDisabled(b)) return false;
        const t = txt(b).toLowerCase();
        const al = (b.getAttribute("aria-label") || "").trim().toLowerCase();
        return OPEN_TEXTS.includes(t) || OPEN_TEXTS.includes(al);
      });
      return cands[0] || null;
    };
    // Nunca se sale de la fila: subiendo por los ancestros se acababa pulsando el «Responder» de OTRO comentario.
    return search(scope);
  }

  // Busca el boton de enviar dentro de un contenedor concreto. OPEN_TEXTS y
  // SUBMIT_TEXTS se solapan a proposito ("Responder" es a la vez el boton que
  // abre la caja y, en algunas variantes de Studio, el que envia), asi que la
  // unica forma fiable de no coger el boton equivocado (hipotesis H2 del
  // traspaso: un "Responder" de otra fila o de un menu) es acotar la busqueda
  // al contenedor correcto, no solo filtrar por texto y orden de documento.
  function buscarBotonEnviar(scope, field, opener) {
    const byId = scope.querySelector("ytcp-button#submit-button, #submit-button");
    if (byId && isVisible(byId) && byId !== opener && !esNuestro(byId)) return byId;

    const cands = [...scope.querySelectorAll("ytcp-button, button, tp-yt-paper-button")].filter((b) => {
      if (b === opener) return false;
      if (esNuestro(b)) return false;
      if (!isVisible(b)) return false;
      const t = txt(b).toLowerCase();
      const al = (b.getAttribute("aria-label") || "").trim().toLowerCase();
      if (!SUBMIT_TEXTS.includes(t) && !SUBMIT_TEXTS.includes(al)) return false;
      // Debe ir DESPUES del campo en orden de documento: el boton que abre
      // la caja siempre esta antes.
      return !!(field.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    return cands[0] || null;
  }

  function findSubmitButton(field, opener, row) {
    // Paso 0: el contenedor real y mas cercano de la caja de respuesta
    // (confirmado con diagnostico-dom.js: el campo vive dentro de
    // ytcp-commentbox). Es la busqueda MAS segura de todas: a diferencia de
    // acotar solo a `row` -que findThreadRoot() resuelve como el hilo
    // COMPLETO, con todas sus respuestas ya publicadas- esto no puede
    // alcanzar el boton "Responder" sin pulsar de una respuesta anterior del
    // mismo hilo (hallazgo de revision: SUBMIT_TEXTS y OPEN_TEXTS comparten
    // "responder" a proposito, asi que ese boton ajeno pasaria el filtro por
    // texto+orden de documento si cayera dentro de `row`).
    const cajaLocal = field.closest("ytcp-commentbox, ytcp-mentionable-textarea, ytcp-form-textarea");
    if (cajaLocal) {
      const found = buscarBotonEnviar(cajaLocal, field, opener);
      if (found) return found;
    }

    // Paso 1: acotado a la fila que ya hemos identificado como la correcta.
    // Es la busqueda mas segura porque no puede alcanzar el boton de otra
    // fila, sea cual sea su texto.
    if (row && row.contains(field)) {
      const found = buscarBotonEnviar(row, field, opener);
      if (found) return found;
    }

    // Paso 2 (respaldo): subir por los ancestros del campo, como antes de
    // acotar por fila. Se detiene si el contenedor ya es demasiado grande
    // para ser la caja de este comentario (mismo umbral que findThreadRoot),
    // por si el boton se renderiza fuera de la fila (portal/dialogo).
    let n = field.parentElement;
    for (let i = 0; i < 10 && n; i++) {
      if ((n.offsetHeight || 0) > 1600) break;
      const found = buscarBotonEnviar(n, field, opener);
      if (found) return found;
      n = n.parentElement;
    }
    return null;
  }

  // Cierra las cajas de respuesta que esten VACIAS. Una caja con texto dentro
  // es trabajo tuyo a medio escribir: no se toca, se aborta y se avisa.
  async function closeOpenBoxes() {
    let conTexto = false;
    for (const f of visibleFields()) {
      if (norm(fieldText(f))) { conTexto = true; continue; }
      let n = f.parentElement;
      for (let i = 0; i < 8 && n; i++) {
        const cancel = [...n.querySelectorAll("ytcp-button, button")].find((b) => {
          if (esNuestro(b)) return false;
          const t = txt(b).toLowerCase();
          const al = (b.getAttribute("aria-label") || "").trim().toLowerCase();
          return (CANCEL_TEXTS.includes(t) || CANCEL_TEXTS.includes(al)) && isVisible(b);
        });
        if (cancel) { realClick(cancel); break; }
        n = n.parentElement;
      }
    }
    await sleep(350);

    /* Si sigue habiendo cajas VACIAS visibles (sin boton "Cancelar"
       reconocible), Escape es el segundo intento. Antes se despachaba sobre
       `document`: un evento de teclado despachado ahi solo invoca listeners
       atados al propio document, nunca llega a los descendientes (los
       eventos solo burbujean HACIA ARRIBA desde su origen real). Si Studio
       escucha Escape en el propio campo o en un ancestro suyo -lo habitual
       en un componente Angular/CDK-, ese despacho no llegaba nunca y la caja
       jamas se cerraba por esta via, por vacia que estuviera. Ahora se
       despacha sobre cada campo (con foco primero, como haria un usuario
       real), para que SI burbujee por sus ancestros reales. Con reintento:
       una caja recien montada puede tardar un ciclo en registrar el listener.   */
    for (let intento = 1; intento <= 2 && !conTexto && visibleFields().length; intento++) {
      for (const f of visibleFields()) {
        try { f.focus(); } catch (e) {}
        const opts = { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true };
        f.dispatchEvent(new KeyboardEvent("keydown", opts));
        f.dispatchEvent(new KeyboardEvent("keyup", opts));
      }
      await sleep(350);
    }
    return { conTexto };
  }

  /* Insercion de texto.
     Metodo 1 — execCommand con seleccion explicita. Genera eventos de
     entrada de confianza, indistinguibles de escribir a mano, que es lo que
     Angular espera. Requiere foco Y seleccion: la v1 no fijaba la seleccion,
     que es la causa mas probable de que te cayera al fallback de pegar.
     Metodo 2 — mundo principal via background (setters nativos + InputEvent).
     Tras cada metodo se RELEE el campo para comprobar que el texto esta. */
  async function insertText(field, text) {
    try { await navigator.clipboard.writeText(text); } catch { /* sin permiso: da igual */ }

    field.focus();
    field.click();

    if (field.tagName === "TEXTAREA") {
      // El campo real de Studio (confirmado con diagnostico-dom.js contra el
      // DOM real) es un <textarea>: no participa en window.getSelection() ni
      // en Range como un contenteditable, asi que execCommand no le afecta.
      // El setter nativo del value + los eventos que escucha un formulario
      // reactivo (input, change) es el metodo correcto aqui.
      try {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
        setter.call(field, text);
        field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
        field.dispatchEvent(new Event("change", { bubbles: true }));
      } catch (e) { warn("insercion en textarea:", e.message); }

      await sleep(150);
      if (contentMatches(field, text)) return "textarea-setter";
      log("el setter de textarea no ha registrado el texto; probando mundo principal");
    } else {
      try {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(field);
        sel.removeAllRanges();
        sel.addRange(range);
      } catch (e) { warn("seleccion:", e.message); }

      try {
        document.execCommand("delete", false, null);
        document.execCommand("insertText", false, text);
      } catch (e) { warn("execCommand:", e.message); }

      await sleep(220);
      if (contentMatches(field, text)) {
        if (/\n\s*\n/.test(text) && !/\n/.test(field.innerText || "")) {
          warn("YouTube ha aplanado los saltos de parrafo de la respuesta.");
        }
        return "execCommand";
      }
      log("execCommand no ha registrado el texto; probando mundo principal");
    }

    // Nonce por invocacion: sin el, dos filas con el plan B en vuelo a la
    // vez comparten el mismo selector "[data-yra2-target='1']" en el mundo
    // principal, y una respuesta tardia de la fila A (p.ej. tras su propio
    // timeout) podria escribir el texto de A en el campo de la fila B si B
    // ya lo habia marcado para su propio intento (hallazgo de revision).
    const nonce = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    field.setAttribute("data-yra2-target", nonce);
    const r = await send({ type: "INSERT_MAIN", payload: { text, nonce } }, 12000);
    field.removeAttribute("data-yra2-target");
    await sleep(320);
    if (contentMatches(field, text)) return `main:${r?.method || "?"}`;

    return null;
  }

  function contentMatches(field, text) {
    const got = norm(fieldText(field));
    const want = norm(text);
    if (!got) return false;
    return got === want; // identico: con el 90 % valia un texto cortado
  }

  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled === true) return true;
    if (el.hasAttribute("disabled")) return true;
    if (el.getAttribute("aria-disabled") === "true") return true;
    const inner = el.querySelector?.("button");
    if (inner && (inner.disabled || inner.hasAttribute("disabled"))) return true;
    return false;
  }

  function clickEl(el) {
    const target = el.querySelector?.("button:not([disabled])") || el;
    target.click();
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none" || cs.opacity === "0") return false;
    return true;
  }

  /* ==========================================================================
     7. CONTROL DE CALIDAD DEL TEXTO GENERADO
     ========================================================================== */

  function topeDeLongitud(commentText) {
    return Math.min(Math.max(String(commentText || "").trim().length * 2, 200), 900); // el mismo que el del prompt
  }

  // Datos de aspecto «oficial» que no estan en ninguna fuente que la IA tuviera delante (video, comentario, hilo).
  function datosSinFuente(t, fuentes) {
    const f = String(fuentes || "").toLowerCase();
    const numero = (n) => new RegExp(`(?<![\\d.,])${n.replace(/[.,]/g, "[.,]")}(?![\\d]|[.,]\\d)`).test(f);
    const out = new Set();
    for (const m of t.matchAll(/\bart(?:[ií]culos?|s?\.)\s*(\d+)/gi)) {
      if (!new RegExp(`art\\p{L}*\\.?\\s*${m[1]}(?!\\d)`, "u").test(f)) out.add(m[0]);
    }
    for (const m of t.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:%|por ciento)/gi)) if (!numero(m[1])) out.add(m[0]);
    for (const m of t.matchAll(/\bV\d{4}-\d{2}\b/g)) if (!f.includes(m[0].toLowerCase())) out.add(m[0]);
    if (/\ben tu caso\b/i.test(t)) out.add("en tu caso");
    return [...out];
  }

  function vetReply(raw, commentText, fuentes = null) {
    let t = String(raw || "").trim();
    t = t.replace(/^```[a-z]*\s*/i, "").replace(/\s*```$/, "").trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("«") && t.endsWith("»"))) {
      t = t.slice(1, -1).trim();
    }
    // YouTube no pinta Markdown: «**venta**» sale con los asteriscos.
    t = t.replace(/\*\*([^*\n]+)\*\*/g, "$1").replace(/__([^_\n]+)__/g, "$1").replace(/^#{1,4}\s+/gm, "").replace(/`([^`\n]+)`/g, "$1");
    const issues = [];
    let fatal = false;

    if (!t || t.length < 2) { issues.push("respuesta vacia"); fatal = true; }
    if (/NO[_ ]RESPONDER/.test(t)) { issues.push("la IA ha pedido no contestar"); fatal = true; }
    if (t.length > 2000) issues.push(`respuesta muy larga (${t.length} caracteres)`);

    // Tope duro de proporcion respecto al comentario (misma formula que la
    // orientacion que ya recibe el modelo en buildUserMessage, background.js):
    // nunca mas de 2 veces su longitud (historial: 5x -> 4x -> 3x -> 2x; las
    // tres primeras bajadas no bastaron -casos reales con ratio por debajo
    // del tope de turno que el usuario seguia viendo largos-, asi que esta
    // vez se estrecha tambien el objetivo, no solo el tope: ver TRASPASO.md
    // §16), con un minimo de 200 para no castigar comentarios de pocas
    // palabras. No es fatal -la respuesta puede seguir siendo buena, solo
    // desproporcionada- asi que pasa a revision en vez de autopublicarse,
    // igual que "respuesta muy larga".
    if (commentText) {
      const largoComentario = String(commentText).trim().length;
      const topeDuro = topeDeLongitud(commentText);
      if (largoComentario && t.length > topeDuro) {
        issues.push(`respuesta desproporcionada (${t.length} caracteres frente a ${largoComentario} del comentario)`);
      }
    }

    const leak = /COMENTARIO A RESPONDER|TRANSCRIPCI[OÓ]N DEL V[IÍ]DEO|CONTEXTO EXTRA|SYSTEM PROMPT/i;
    if (leak.test(t)) { issues.push("fuga del prompt"); fatal = true; }

    const flags = [
      [/excelente pregunta/i, "muletilla prohibida"],
      [/\bcomo (una )?(ia|inteligencia artificial)\b/i, "se identifica como IA"],
      [/\bas an ai\b/i, "se identifica como IA"],
      [/modelo de lenguaje/i, "se identifica como IA"],
      [/no (puedo|tengo la capacidad de) (ayudarte|responder|acceder)/i, "respuesta evasiva"],
      [/\[(insertar|completar|tu nombre|nombre del)/i, "marcador sin rellenar"],
    ];
    for (const [re, label] of flags) if (re.test(t)) issues.push(label);

    return { text: t, issues, fatal, sinFuente: fuentes === null ? [] : datosSinFuente(t, fuentes) };
  }

  /* ==========================================================================
     8. INTERFAZ
     ========================================================================== */

  // Panel: se ancla al body en coordenadas de documento. Asi escapa de
  // cualquier ancestro con overflow:hidden (el motivo por el que la v1 lo
  // clavaba arriba tapando el primer comentario) y a la vez acompaña al
  // scroll de la pagina.
  function showPanel(row, btn, text, meta) {
    document.querySelectorAll(".yra2-panel").forEach((p) => p.remove());
    let generado = text; // lo que propuso la IA (cambia con «Regenerar»): para saber si Sergi lo ha retocado

    const panel = document.createElement("div");
    panel.className = "yra2-panel";

    const trBadge = meta.reaccion
      ? `<span class="yra2-tag yra2-tag--ok">elogio o saludo · respuesta corta</span>`
      : meta.transcript?.ok
        ? `<span class="yra2-tag yra2-tag--ok">transcripcion ${Math.round(meta.transcript.text.length / 1000)}k</span>`
        : `<span class="yra2-tag yra2-tag--warn">sin transcripcion</span>`;

    panel.innerHTML = `
      <div class="yra2-panel-head">
        <div class="yra2-panel-title">Revisa antes de publicar</div>
        <div class="yra2-tags">${trBadge}</div>
        <button class="yra2-x" type="button" aria-label="Cerrar">✕</button>
      </div>
      ${meta.reasons?.length ? `<div class="yra2-why">No se ha publicado sola: ${escapeHtml(meta.reasons.join(" · "))}</div>` : ""}
      <textarea class="yra2-text" spellcheck="true"></textarea>
      <div class="yra2-panel-foot">
        <button class="yra2-act yra2-act--primary" data-act="publish" type="button">Publicar</button>
        <button class="yra2-act" data-act="copy" type="button">Copiar</button>
        <button class="yra2-act" data-act="regen" type="button">Regenerar</button>
        <span class="yra2-count"></span>
      </div>
    `;

    document.body.appendChild(panel);
    placePanel(panel, row);

    const ta = panel.querySelector(".yra2-text");
    ta.value = text;
    const counter = panel.querySelector(".yra2-count");
    const updateCount = () => { counter.textContent = `${ta.value.length} caracteres`; };
    ta.addEventListener("input", updateCount);
    updateCount();

    panel.querySelector(".yra2-x").addEventListener("click", () => panel.remove());

    panel.addEventListener("click", async (e) => {
      const act = e.target?.dataset?.act;
      if (!act) return;

      if (act === "copy") {
        try { await navigator.clipboard.writeText(ta.value); e.target.textContent = "Copiado"; }
        catch { e.target.textContent = "No se ha podido copiar"; }
        setTimeout(() => { e.target.textContent = "Copiar"; }, 1800);
        return;
      }

      if (act === "publish") {
        if (state.busy) { toast("Hay una respuesta en curso.", "warn"); return; }
        state.busy = true;
        e.target.disabled = true;
        e.target.textContent = "Publicando…";
        const publicado = ta.value;
        const prev = Number(state.cfg.countdown);
        state.cfg.countdown = 0; // ya lo ha revisado el humano
        panel.querySelectorAll(".yra2-act").forEach((b) => { b.disabled = true; });
        let res;
        try {
          res = await publish(btn, filaObjetivo(meta.objetivo, row), null, publicado, () => {}, meta.objetivo);
        } catch (err) {
          res = { ok: false, error: `Error inesperado: ${err.message}` };
        } finally {
          state.cfg.countdown = prev;
          releaseBusy();
        }
        panel.querySelectorAll(".yra2-act").forEach((b) => { b.disabled = false; });
        e.target.textContent = "Publicar";
        if (res.ok) {
          panel.remove();
          toast("Respuesta publicada.", "ok");
          guardarRespuesta({ ...meta.ficha, respuesta_ia: generado, respuesta_final: publicado,
            tipo: norm(publicado) === norm(generado) ? "ia" : "editada" });
          olvidarSaltado(meta.objetivo);
          if (state.cfg.likeOnPublish) likeComment(filaObjetivo(meta.objetivo, res.row));
        } else if (res.incierto) {
          panel.remove(); // sin boton «Publicar» delante: puede que ya haya salido
          toast(res.error, "err");
        } else {
          inlineMessage(panel, res.error, "error");
          toast(res.error, "err"); // tambien fuera del panel, por si se cierra
        }
        return;
      }

      if (act === "regen") {
        if (state.busy) { toast("Hay una respuesta en curso.", "warn"); return; }
        // Cerrojo global mientras dura la llamada a la API (hallazgo de
        // revision): antes solo se deshabilitaba este boton, asi que
        // "Publicar" seguia activo en el mismo panel y un clic ahi mientras
        // la regeneracion estaba en vuelo arrancaba publish() en paralelo
        // -el mismo escenario que el cerrojo de runFlow() existe para
        // evitar-, con el riesgo de publicar el texto viejo mientras el
        // panel se reescribia por debajo con el nuevo.
        state.busy = true;
        panel.querySelectorAll(".yra2-act").forEach((b) => { b.disabled = true; });
        e.target.textContent = "Regenerando…";
        try {
          const texto = meta.objetivo.texto;
          const payload = meta.payload || { commentText: texto, videoTitle: meta.videoTitle, transcript: null, autor: meta.objetivo.autor };
          const gen = await send({ type: "GENERATE_REPLY", payload }, GEN_REPLY_TIMEOUT_MS);
          if (gen?.ok && gen.saltar) inlineMessage(panel, `La IA prefiere no contestar: ${gen.motivo}`, "error");
          else if (gen?.ok) {
            const v = vetReply(gen.reply, texto, meta.fuentes ?? null);
            ta.value = generado = v.text;
            updateCount();
            if (v.sinFuente.length) inlineMessage(panel, `Ojo, no sale del vídeo: ${v.sinFuente.join(", ")}`, "error");
          }
          else inlineMessage(panel, gen?.error || "Error al regenerar.", "error");
        } finally {
          releaseBusy();
          panel.querySelectorAll(".yra2-act").forEach((b) => { b.disabled = false; });
          e.target.textContent = "Regenerar";
        }
      }
    });

    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }

  function placePanel(panel, row) {
    const r = row.getBoundingClientRect();
    const width = Math.min(760, window.innerWidth - 48);
    let left = r.left + window.scrollX;
    if (left + width > window.scrollX + window.innerWidth - 24) {
      left = window.scrollX + window.innerWidth - width - 24;
    }
    panel.style.width = `${width}px`;
    panel.style.left = `${Math.max(window.scrollX + 16, left)}px`;
    panel.style.top = `${r.bottom + window.scrollY + 8}px`;
  }

  // Cuenta atras antes de publicar. Resuelve "go", "edit" o "cancel".
  function countdownOverlay(seconds, text) {
    return new Promise((resolve) => {
      document.querySelectorAll(".yra2-countdown").forEach((e) => e.remove());

      const box = document.createElement("div");
      box.className = "yra2-countdown";
      box.innerHTML = `
        <div class="yra2-cd-ring"><span class="yra2-cd-num">${seconds}</span></div>
        <div class="yra2-cd-body">
          <div class="yra2-cd-title">Publicando la respuesta</div>
          <div class="yra2-cd-preview"></div>
        </div>
        <div class="yra2-cd-acts">
          <button class="yra2-act" data-cd="edit" type="button">Editar</button>
          <button class="yra2-act yra2-act--danger" data-cd="cancel" type="button">Cancelar</button>
        </div>
      `;
      box.querySelector(".yra2-cd-preview").textContent =
        text.length > 130 ? text.slice(0, 130) + "…" : text;
      document.body.appendChild(box);

      let left = seconds;
      const num = box.querySelector(".yra2-cd-num");
      const finish = (verdict) => {
        clearInterval(timer);
        document.removeEventListener("keydown", onKey, true);
        state.abort = null;
        box.remove();
        resolve(verdict);
      };
      const timer = setInterval(() => {
        left -= 1;
        num.textContent = String(Math.max(0, left));
        if (left <= 0) finish("go");
      }, 1000);

      const onKey = (e) => {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish("cancel"); }
      };
      document.addEventListener("keydown", onKey, true);

      box.addEventListener("click", (e) => {
        const v = e.target?.dataset?.cd;
        if (v) finish(v);
      });

      state.abort = () => finish("cancel");
    });
  }

  function toast(message, kind = "ok") {
    const t = document.createElement("div");
    t.className = `yra2-toast yra2-toast--${kind}`;
    t.textContent = message;
    // .yra2-countdown y .yra2-toast comparten exactamente la misma esquina
    // (position:fixed; right:24px; bottom:24px en styles.css), y el
    // countdown tiene el z-index mas alto: si hay una cuenta atras en marcha
    // en OTRA fila cuando esto se dispara -p.ej. el aviso "Hay una respuesta
    // en curso" al pulsar el boton de una segunda fila mientras la primera
    // publica- el toast queda tapado por completo detras del countdown,
    // invisible, justo el caso en que mas hace falta que se vea (hallazgo de
    // revision). Si hay un countdown visible, el toast se apila encima de el
    // en vez de solaparlo.
    if (document.querySelector(".yra2-countdown")) t.style.bottom = "110px";
    document.body.appendChild(t);
    t.addEventListener("click", () => t.remove());
    setTimeout(() => t.remove(), kind === "err" ? 12000 : 4500);
  }

  function inlineMessage(container, message, kind) {
    if (!container || !container.isConnected) { toast(message, kind === "error" ? "err" : "ok"); return; }
    container.querySelector(":scope > .yra2-inline")?.remove();
    const el = document.createElement("div");
    el.className = `yra2-inline yra2-inline--${kind}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => el.remove(), 9000);
  }

  /* ==========================================================================
     9. UTILIDADES
     ========================================================================== */

  function txt(el) {
    return (el?.innerText || el?.textContent || "").trim();
  }

  function norm(s) {
    return String(s).replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function waitFor(fn, { timeout = 5000, interval = 100 } = {}) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      (function tick() {
        let v = null;
        try { v = fn(); } catch { v = null; }
        if (v) return resolve(v);
        if (Date.now() - t0 >= timeout) return resolve(null);
        setTimeout(tick, interval);
      })();
    });
  }

  function send(message, timeoutMs = 45000) {
    return new Promise((resolve) => {
      let hecho = false;
      const acabar = (v) => { if (!hecho) { hecho = true; clearTimeout(t); resolve(v); } };
      // Sin este tope, si el service worker no responde el flujo se queda
      // colgado para siempre y el usuario solo ve que "no pasa nada".
      const t = setTimeout(() => acabar({
        ok: false,
        error: `El proceso de fondo no ha respondido en ${Math.round(timeoutMs / 1000)} s (${message.type}).`,
      }), timeoutMs);
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) acabar({ ok: false, error: chrome.runtime.lastError.message });
          else acabar(response || { ok: false, error: "Sin respuesta del proceso de fondo." });
        });
      } catch (e) {
        acabar({ ok: false, error: e.message });
      }
    });
  }

  function getSettings() {
    return new Promise((resolve) => {
      chrome.storage.local.get(DEFAULTS, (v) => resolve({ ...DEFAULTS, ...v }));
    });
  }

  function leerLocal(defecto) {
    return new Promise((resolve) => {
      try { chrome.storage.local.get(defecto, (v) => resolve({ ...defecto, ...(v || {}) })); } catch { resolve({ ...defecto }); }
    });
  }

  function guardarLocal(o) {
    try { chrome.storage.local.set(o); } catch { /* extension recargada: se pierde solo este apunte */ }
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /* ==========================================================================
     10. LIMPIEZA AUTOMATICA  —  estafas y hate, ocultados del canal (v2.5.0)
     --------------------------------------------------------------------------
     Sergi (29/10/2026): «no quiero tener el boton de bloqueo, el boton de
     sugerir respuesta y el boton de estafas. Quiero que de forma automatica
     se vaya haciendo todo», y elige «Ocultar sola, sin aviso». Ya no hay boton
     «🚫 Buscar estafas» (v2.3.0): cada vez que termina un «Responder con IA»,
     se revisan los comentarios cargados que aun no se han revisado (reglas de
     estafa + enjambre en la propia pagina, y Claude para el resto: estafa,
     hate u ok) y a los de estafa o hate se les OCULTA DEL CANAL (menu ⋮ →
     «Ocultar del canal»; reversible en Configuracion → Comunidad → Usuarios
     ocultos). Nunca «Quitar», que borra para siempre. Comentarios del propio
     canal, nunca. Cada ocultado se apunta en la pestaña YOUTUBE_OCULTADOS de
     BD VIDEOS (motor), con el comentario y el motivo, para poder deshacerlo.
     Lo revisado se recuerda (chrome.storage.local, yraRevisados) para no
     volver a mandarlo a Claude.
     ========================================================================== */

  const SCAM_HIT = "yra2-scam-hit";
  const SCAM_TAG = "yra2-scam-tag";
  const OCULTO = "yra2-oculto";
  // El canal de Sergi es EXACTAMENTE este autor (los identificadores de YouTube son unicos): sus comentarios no se
  // tocan nunca. Cualquier OTRO autor que, quitando acentos, signos y letras parecidas, se lea «sergiandres» o
  // «abogadocripto» es una cuenta que le suplanta (caso real del 01/11/2026: «@Sergi_Anḍres», con una «ḍ» con punto
  // debajo y sin tilde, misma foto, dejando un WhatsApp en las respuestas). La v2.5 daba por propio a cualquiera que
  // se le pareciera, y eso protegia justo al suplantador.
  // v2.10.2 (14/11/2026): tambien la cuenta de ACADI, que es de Sergi (Claude marco su «Abrimos plazas :)» como
  // estafa). Sus imitaciones («@Acadi.academía», «@acadi_oficial»…) cuentan como suplantadores.
  const AUTOR_PROPIO = ["@Sergi_Andrés", "@Acadi.academia"];
  const PARECIDAS = { "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "і": "i", "ı": "i", "ӏ": "l",
    "ɑ": "a", "ѕ": "s", "ԁ": "d", "ɡ": "g", "0": "o", "1": "l", "3": "e", "4": "a", "5": "s", "$": "s" };
  function limpiarAutor(a) {
    return String(a || "").normalize("NFC").replace(/[\u200b-\u200f\u2060\ufeff]/g, "").trim();
  }
  function esPropio(autor) {
    const a = limpiarAutor(autor);
    return AUTOR_PROPIO.some((p) => p.normalize("NFC") === a);
  }
  // Solo @Sergi_Andrés: una respuesta de ACADI no cuenta como «ya contestado por el canal».
  function esCanal(autor) {
    return limpiarAutor(autor) === AUTOR_PROPIO[0].normalize("NFC");
  }
  function esqueletoAutor(autor) {
    return limpiarAutor(autor).toLowerCase().normalize("NFD").replace(/\p{M}/gu, "")
      .replace(/./gu, (c) => PARECIDAS[c] || c).replace(/[^a-z]/g, "");
  }
  function suplantaASergi(autor) {
    if (!autor || esPropio(autor)) return false;
    const e = esqueletoAutor(autor);
    return /^(?:sergiandres|abogadocripto|sergiandresabogadocripto|abogadocriptosergiandres)(?:oficial|official|real|team|support|soporte|ayuda|admin|asesor|[a-z]{0,4})$/.test(e)
      || /^acadi(?:academia|academy)?(?:oficial|official|team|support|soporte|ayuda|admin|plazas)?$/.test(e);
  }
  const CT_SEL = "#content-text, [id='content-text']";
  const MENU_SEL = "ytcp-icon-button, tp-yt-paper-icon-button, yt-icon-button, button";
  const MENU_LABEL_RE = /acci[oó]n|acciones|m[aá]s opciones|more|options|opciones|men[uú]/i;
  const OCULTAR_RE = /ocultar (al usuario )?del canal|ocultar usuario|hide user|amagar (l'usuari )?del canal/i;
  const CONFIRMAR_RE = /^(ocultar|ocultar usuario|ocultar del canal|confirmar|aceptar|s[ií]|hide|hide user|ok|confirm)$/i;

  // Limites de palabra que funcionan con acentos (\b de JS solo entiende ASCII:
  // «ayudó» seguido de espacio no tiene \b detras de la «ó»).
  const W0 = "(?<![\\p{L}\\p{N}_])";
  const W1 = "(?![\\p{L}\\p{N}_])";
  const rx = (body) => new RegExp(`${W0}(?:${body})${W1}`, "iu");

  const SCAM_TELEFONO = /(?:\+|00)\s?\d{1,3}[\s().-]*\d{2,4}[\s().-]*\d{2,4}[\s().-]*\d{2,4}/u;
  // Telefono camuflado (01/11/2026: «WhatsAppME┼34625587121»): 9 o mas cifras con como mucho 2 signos raros entre
  // medias, y la app de mensajeria escrita pegada a otras letras (sin limite de palabra).
  const SCAM_DIGITOS = /\d(?:[^\p{L}\d\n]{0,2}\d){8,}/u;
  const SCAM_MENSAJERIA = /whats\s*app|wh?ats?ap|wa\.me|telegram|t\.me\/|signal|wickr|wechat|viber/i;
  // Promocion de tokens o proyectos desconocidos (01/11/2026: «qevorum está tranquilo ahora mismo, pero es
  // precisamente en estos momentos cuando este tipo de proyectos suele explotar», «yo solo intento encontrar
  // proyectos que despeguen pronto, qevorum parece digno de investigar»): enjambres de cuentas que repiten un nombre.
  const SCAM_PUMP = rx("explot(?:ar|ará|e|en|ando)|despeg(?:ar|ue|uen|ará|arán|ando)|x ?\\d{2,4}|to the moon|a la luna|" +
    "pelotazo|gema oculta|joya oculta|infravalorad[oa]s?|antes de que (?:suba|despegue|explote|sea tarde)|" +
    "a[uú]n (?:est[aá]s|est[aá]is) a tiempo|digno de investigar|merece la pena investigar|vale la pena (?:investigar|mirar)|" +
    "ech(?:ad|a|arle|adle) un ojo|a punto de cerrar|antes de que cierre|miedo a perder(?:se|te|lo)?|perder(?:se|te) la oportunidad|" +
    "no te lo pierdas|[uú]ltima oportunidad|fomo|ahora o nunca|plazas limitadas");
  const SCAM_PROYECTO = rx("proyectos?(?! de ley| legislativ| normativ)|tokens?|monedas?|coins?|altcoins?|memecoins?|gemas?|joyas?|preventas?|presales?");
  const ACTIVOS_CONOCIDOS = rx("bitcoin|btc|ethereum|eth|solana|xrp|cardano|bnb|usdt|usdc|oro|plata|nasdaq|ibex|acciones|etfs?");
  const SCAM_CONTACTO = new RegExp(
    `${W0}(?:whats?app|telegram|signal|wickr|dm (?:him|her|them)|write (?:to )?(?:him|her)|` +
    `escr[ií]b(?:ele|ale|e)|cont[aá]ct(?:a|ale|o|ar)|contact (?:him|her|them)|` +
    `lo+k (?:him|her|them) up|google (?:him|her|the name)|b[uú]scal[oa])${W1}|t\\.me/`, "iu");
  const SCAM_MENTOR = rx(
    "asesor|asesora|mentor|mentora|broker|coach|analista|expert[oa]?|se[ñn]ales|signals|" +
    "trader|managed? (?:my )?(?:account|portfolio)|gestion[oó] mi cuenta|ganancias?|profits?|" +
    "returns?|rentabilidad|payout|withdraw|retir[eé]|cambi[oó] mi vida|changed my life|" +
    "financial freedom|libertad financiera|recuper(?:ar|é|e|aci[oó]n) (?:mis |mi )?(?:fondos|bitcoin|btc|cripto)|" +
    "recover(?:y|ed)? (?:my )?(?:funds|bitcoin|btc|crypto)");
  const SCAM_TESTIMONIO = rx(
    "gracias a|thanks to|all thanks to|because of|recomend(?:ó|o|ada|ado)|recommend(?:ed|ing)?|" +
    "me ayud[oó]|helped me|guid(?:ed|ance)|bajo (?:la )?(?:gu[ií]a|direcci[oó]n) de|under (?:the )?guidance");
  const SCAM_NOMBRE = /(?<![\p{L}])(\p{Lu}\p{Ll}{2,}(?:\s\p{Lu}\p{Ll}{2,}){0,2})(?![\p{L}])/gu;
  const SCAM_RUIDO = new Set(["Gracias", "Hola", "Bitcoin", "Ethereum", "Ledger", "Hacienda", "Andorra", "Sergi",
    "Andres", "Andrés", "España", "Spain", "Europa", "Europe", "The", "This", "That", "Thank", "Thanks", "Great",
    "Nice", "Good", "Very", "Yes", "Binance", "Coinbase", "Kraken", "Revolut", "Crypto", "Cripto", "Youtube",
    "YouTube", "Saludos", "Muchas", "Muy", "Buen", "Buenas", "Buenos", "Que", "Qué", "Por", "Para", "Pero", "Como",
    "Cómo", "Hay", "Este", "Esta", "Eso", "Esto", "Gran", "Excelente", "Increíble", "Trezor", "Tangem", "Bit2Me"]);

  // `conversa`: Sergi ya le ha contestado en ese hilo (v2.12.0). Preguntarle como contactar no es reclutar a nadie: esa
  // regla no se le aplica y lo decide Claude. El telefono, el token y el testimonio de un «asesor», si.
  function scamReglas(texto, conversa = false) {
    const t = String(texto || "");
    const tel = SCAM_TELEFONO.test(t), con = SCAM_CONTACTO.test(t), men = SCAM_MENTOR.test(t), tes = SCAM_TESTIMONIO.test(t);
    if (tel && (con || men || tes)) return "teléfono de contacto de un «asesor»";
    if (SCAM_DIGITOS.test(t) && SCAM_MENSAJERIA.test(t)) return "deja un teléfono de WhatsApp o Telegram";
    if (SCAM_PUMP.test(t) && SCAM_PROYECTO.test(t) && !ACTIVOS_CONOCIDOS.test(t)) return "promociona un token o proyecto desconocido";
    if (!conversa && con && (men || tes)) return "pide contactar (WhatsApp/Telegram) con un «asesor»";
    if (men && tes && scamNombres(t).size) return "testimonio de ganancias gracias a una persona";
    return null;
  }

  function scamNombres(texto) {
    const out = new Set();
    for (const m of String(texto || "").matchAll(SCAM_NOMBRE)) {
      if (!SCAM_RUIDO.has(m[1].split(/\s/)[0])) out.add(m[1]);
    }
    return out;
  }

  // Enjambre: 3 o mas cuentas distintas del mismo hilo citando el mismo nombre propio. Por si solo NO dice nada
  // (auditoria del 22/12/2026: tres personas que empezaban con «Pues…» o que hablaban de «Trump» acabaron ocultas,
  // 36 espectadores reales): hace falta que al menos uno de los que lo citan tenga ya una señal de estafa (reglas o
  // Claude), y solo cuentan los que citan el nombre, nunca el hilo entero. Devuelve { ids: Map(id → motivo), nombres }.
  function scamEnjambre(units, conSenal) {
    const ids = new Map();
    const nombres = new Set();
    const hilos = new Map();
    for (const u of units) {
      if (!hilos.has(u.hilo)) hilos.set(u.hilo, []);
      hilos.get(u.hilo).push(u);
    }
    for (const grupo of hilos.values()) {
      const citas = new Map();
      for (const u of grupo) {
        for (const n of scamNombres(u.texto)) {
          if (!citas.has(n)) citas.set(n, []);
          citas.get(n).push(u);
        }
      }
      for (const [n, quienes] of citas) {
        const cuentas = new Set(quienes.map((u) => u.autor || u.id)).size;
        if (cuentas < 3 || !marcaValida(n) || !quienes.some((u) => conSenal.has(u.id))) continue;
        if (!quienes.some((u) => citadoDentro(u.texto, n))) continue;
        nombres.add(n);
        for (const u of quienes) if (!ids.has(u.id)) ids.set(u.id, `enjambre: ${cuentas} cuentas citan a «${n}»`);
      }
    }
    return { ids, nombres };
  }

  // El nombre sale alguna vez SIN abrir frase (al principio de una frase cualquier palabra lleva mayuscula).
  function citadoDentro(texto, nombre) {
    const t = String(texto || "");
    for (let i = t.indexOf(nombre); i >= 0; i = t.indexOf(nombre, i + 1)) {
      const antes = t.slice(0, i).replace(/[\s"'«“¿¡(]+$/u, "");
      if (antes && !/[.!?…:\n]$/.test(antes) && !/\n\s*$/.test(t.slice(0, i))) return true;
    }
    return false;
  }

  // Palabras que nunca pueden ser la «marca» de una estafa: corrientes, nombres de pila, personajes publicos y productos
  // conocidos. Una marca oculta a TODO el que la nombre, en cualquier video.
  const NO_MARCA = new Set((
    "pues una uno unos unas los las con sin segun según aunque tambien también entonces ahora solo sólo siempre nunca creo claro bueno mira " +
    "cuando donde quien porque todo todos toda todas nada algo alguien hoy ayer mañana esto eso ese esa este esta aqui aquí alli allí yo tu tú " +
    "el él ella ellos nosotros usted ustedes si sí no ya que qué como cómo cual cuál cuanto cuánto grande enhorabuena felicidades video vídeo canal " +
    "banco bancos gobierno estado estados hacienda impuestos dinero euro euros dolar dólar fiat efectivo wallet wallets exchange token tokens " +
    "proyecto preventa moneda monedas cripto criptos criptomonedas crypto asesor asesora mentor broker trader experto plataforma empresa " +
    "españa andorra suiza portugal europa argentina mexico méxico venezuela uruguay chile colombia dubai dubái panama panamá paraguay china rusia " +
    "madrid barcelona usa eeuu estados unidos union europea unión europea banco central " +
    "sergi andres andrés sergio david paul daniel gabriel jose josé juan maria maría pedro luis carlos antonio manuel javier miguel angel ángel ana " +
    "laura marta pablo jorge alberto fernando francisco rafael ramon ramón raul raúl ivan iván alex marc helena elena victor víctor oscar óscar " +
    "john james michael robert william mark peter thomas george steve anna sarah lisa emma " +
    "trump biden sanchez sánchez montero lagarde lagarta milei maduro putin musk saylor powell satoshi nakamoto von der leyen ursula feijoo feijóo abascal " +
    "ledger trezor tangem bitbox keystone coldcard jade safepal metamask rabby phantom exodus atomic trust binance coinbase kraken bybit bitget okx kucoin " +
    "bitvavo bit2me bitpanda lbank mexc bingx revolut n26 wise bbva santander caixabank sabadell bankinter ing paypal visa mastercard meru kast stable " +
    "myinvestor degiro etoro seqra sequra hotmart youtube google telegram whatsapp instagram abast acadi monero cardano polkadot litecoin dogecoin tether circle " +
    "aave uniswap hyperliquid lido chainlink avalanche polygon ripple strategy blackrock"
  ).split(" "));
  function marcaValida(marca) {
    const m = String(marca || "").trim().toLowerCase();
    if (m.length < 4 || m.length > 30 || !/\p{L}{3}/u.test(m)) return false;
    if (ACTIVOS_CONOCIDOS.test(m)) return false;
    return !m.split(/\s+/).every((x) => NO_MARCA.has(x));
  }

  // Cada comentario visible (principal o respuesta) como unidad independiente:
  // el ancestro mas alto del nodo de texto que no contiene OTRO nodo de texto.
  function scamUnits() {
    const textos = [...document.querySelectorAll(CT_SEL)]
      .filter((el, i, arr) => arr.indexOf(el) === i && !esNuestro(el) && isVisible(el));
    const units = [];
    textos.forEach((el, i) => {
      let unit = el.closest("ytcp-comment") || el;
      while (unit === el || unit.localName !== "ytcp-comment") {
        const p = unit.parentElement;
        if (!p || p === document.body) break;
        const dentro = [...p.querySelectorAll(CT_SEL)].filter((x) => x !== el);
        if (dentro.length) break;
        unit = p;
      }
      const hiloEl = el.closest("ytcp-comment-thread") || unit;
      const primero = hiloEl.querySelector(CT_SEL);
      units.push({
        id: `u${i}`,
        el,
        unit,
        hilo: hiloEl,
        texto: textWithEmoji(el) || txt(el),
        autor: scamAutor(unit),
        padre: primero && primero !== el ? (textWithEmoji(primero) || txt(primero)) : "",
      });
    });
    return units;
  }

  function scamAutor(unit) {
    for (const sel of ["[id='author-text']", "a[id='name']", "[id='name']", "[id*='author']", ".author", "[class*='author']"]) {
      const el = unit.querySelector(sel);
      const t = el && txt(el);
      if (t && t.length < 80) return t.replace(/\s+/g, " ").trim();
    }
    for (const el of unit.querySelectorAll("a, span, yt-formatted-string")) {
      if (el.children.length) continue;
      const t = txt(el);
      if (t.startsWith("@") && t.length < 60) return t;
    }
    return "";
  }

  // Sergi ya habla con esta persona en este hilo: un comentario SUYO anterior con una respuesta de Sergi entre medias
  // (27/12/2026: @noniná2, a quien Sergi habia contestado dos veces, pregunto «cómo poner en contacto contigo? … Wsap si»
  // y la limpieza lo oculto como estafa; al ocultarlo, YouTube borro el hilo entero). Quien le suplanta nunca cuenta.
  function conversaConSergi(u) {
    if (!u.autor || suplantaASergi(u.autor)) return false;
    const lista = comentariosDelHilo(u.unit);
    const yo = lista.findIndex((c) => c.unit === u.unit);
    if (yo < 2) return false;
    return lista.slice(0, yo).some((c, i) => c.autor === lista[yo].autor
      && contestadoEntre(lista, i, yo, getCommentId(c.unit)));
  }

  function claveComentario(u) {
    return `${u.autor}|${norm(u.texto)}`.slice(0, 300);
  }

  function esBotonMenu(b) {
    const label = ((b.getAttribute("aria-label") || b.getAttribute("title") || "")).trim();
    if (label && MENU_LABEL_RE.test(label) && !LIKE_WORDS.some((w) => label.toLowerCase().includes(w))) return true;
    const icon = (b.getAttribute("icon") || b.querySelector("[icon]")?.getAttribute("icon") || "").toLowerCase();
    return /more|vert|ellipsis|dots/.test(icon);
  }

  // El boton ⋮ de ESTE comentario: dentro del hilo, el boton de menu cuyo
  // comentario inmediatamente anterior (en orden de documento) es este. Asi
  // vale tanto si el menu cuelga del comentario como de la barra de debajo,
  // y nunca coge el de otra respuesta del mismo hilo.
  function menuDe(u) {
    const propio = u.el.closest("ytcp-comment")?.querySelector("#action-menu-button");
    if (propio && isVisible(propio)) return propio;
    const scope = u.hilo || u.unit;
    const textos = [...scope.querySelectorAll(CT_SEL)].filter((t) => !esNuestro(t));
    const cands = [...scope.querySelectorAll(MENU_SEL)]
      .filter((b) => !esNuestro(b) && isVisible(b) && esBotonMenu(b))
      .filter((c, _, arr) => !arr.some((o) => o !== c && o.contains(c)));
    for (const c of cands) {
      let previo = null;
      for (const t of textos) if (t.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING) previo = t;
      if (previo === u.el) return c;
    }
    return null;
  }

  // DOM real (23/12/2026): el menu ⋮ es un tp-yt-paper-dialog#action-menu-dialog. #main-menu es el menu lateral de Studio.
  const MENUS_SEL = "#action-menu-dialog, tp-yt-iron-dropdown, tp-yt-paper-listbox, ytcp-text-menu, tp-yt-paper-dialog, [role='menu']";
  const ITEMS_SEL = "tp-yt-paper-item, [role='menuitem'], [role='option']";

  function menusAbiertos() {
    return [...document.querySelectorAll(MENUS_SEL)].filter((m) => !m.closest("#main-menu") && !esNuestro(m) && isVisible(m)
      && [...m.querySelectorAll(ITEMS_SEL)].some((x) => isVisible(x) && txt(x)));
  }

  async function cerrarMenus() {
    if (!menusAbiertos().length) return;
    const ev = { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true, composed: true };
    try { (document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", ev)); } catch { /* nada */ }
    if (await waitFor(() => !menusAbiertos().length, { timeout: 600, interval: 100 })) return;
    const fondo = document.querySelector("tp-yt-iron-overlay-backdrop");
    realClick(fondo && isVisible(fondo) ? fondo : document.body);
    await waitFor(() => !menusAbiertos().length, { timeout: 600, interval: 100 });
  }

  function opcionOcultar() {
    for (const m of menusAbiertos()) {
      const it = [...m.querySelectorAll(ITEMS_SEL)].find((x) => isVisible(x) && txt(x).length <= 40 && OCULTAR_RE.test(txt(x)));
      if (it) return it;
    }
    return null;
  }

  function botonConfirmar() {
    for (const d of document.querySelectorAll("tp-yt-paper-dialog, ytcp-dialog, ytcp-confirmation-dialog, [role='dialog'], [role='alertdialog']")) {
      if (esNuestro(d) || !isVisible(d) || d.id === "action-menu-dialog" || d.querySelector(ITEMS_SEL)) continue;
      const b = [...d.querySelectorAll("ytcp-button, tp-yt-paper-button, button")]
        .find((x) => isVisible(x) && CONFIRMAR_RE.test(txt(x) || (x.getAttribute("aria-label") || "").trim()));
      if (b) return b;
    }
    return null;
  }

  /* Studio RECICLA las cajas de la lista (caso real, 29/10/2026, con el filtro
     «Sin responder»): al publicar una respuesta ese comentario sale de la
     lista y los de debajo suben a las mismas cajas. Una caja que hace un
     segundo era «Te recomiendo un curso de ESPAÑOL» puede ser ahora «Sandbox?»
     de otra persona. Por eso, justo antes de abrir el menu y otra vez con el
     menu abierto, se comprueba que en la caja sigue EL MISMO comentario del
     MISMO autor; si no, no se oculta nada (se reintenta en la siguiente). */
  function textoDe(el) {
    return norm(textWithEmoji(el) || txt(el));
  }

  function sigueIgual(u) {
    return Boolean(u.el?.isConnected && isVisible(u.el) && textoDe(u.el) === norm(u.texto) && scamAutor(u.unit) === u.autor);
  }

  // El comentario de u tal como esta AHORA en la pagina (puede haber cambiado de caja), o null.
  function resolverActual(u) {
    if (sigueIgual(u)) return u;
    const k = claveComentario(u);
    return scamUnits().find((x) => claveComentario(x) === k) || null;
  }

  // Espera a que la lista deje de moverse (ms sin cambios), como mucho max ms.
  function esperarCalma(ms = 800, max = 5000) {
    return new Promise((resolve) => {
      let t = null;
      const fin = () => { obs.disconnect(); clearTimeout(t); clearTimeout(tope); resolve(); };
      const obs = new MutationObserver((muts) => {
        if (muts.every((m) => (m.target.closest ? m.target : m.target.parentElement)?.closest?.(".yra2-toast, .yra2-scam-tag, .yra2-saltado, .yra2-btn, #yra2-estado")
          || (m.addedNodes?.length && [...m.addedNodes].every((n) => n.nodeType === 1 && esNuestro(n))))) return;
        clearTimeout(t); t = setTimeout(fin, ms);
      });
      obs.observe(document.body, { childList: true, subtree: true, characterData: true });
      t = setTimeout(fin, ms);
      const tope = setTimeout(fin, max);
    });
  }

  // ⋮ → «Ocultar del canal» (y la confirmacion, si Studio la pide) y COMPROBAR que ha quedado oculto (v2.11.0: antes se
  // apuntaba «oculto» con solo pulsar). `autorYaOculto`: Studio oculta a la persona, asi que a sus demas comentarios les
  // desaparece la opcion o el menu entero; eso no es un error.
  async function ocultarDelCanal(u, autorYaOculto = false) {
    if (!sigueIgual(u)) return { ok: false, reintentar: true, error: "el comentario ha cambiado de sitio" };
    const conSuAutor = { ok: true, resultado: "oculto (con su autor)" };
    const menu = menuDe(u);
    if (!menu) return autorYaOculto ? conSuAutor : { ok: false, error: "no encuentro el menú ⋮ del comentario" };
    await cerrarMenus();
    realClick(menu);
    const item = await waitFor(opcionOcultar, { timeout: 3000, interval: 100 });
    if (!item) {
      const abierto = menusAbiertos().length > 0;
      await cerrarMenus();
      if (autorYaOculto) return conSuAutor;
      return { ok: false, error: abierto ? "el menú no tiene «Ocultar del canal»" : "el menú ⋮ no se ha abierto" };
    }
    if (!sigueIgual(u)) { await cerrarMenus(); return { ok: false, reintentar: true, error: "el comentario ha cambiado de sitio con el menú abierto" }; }
    realClick(item);
    const conf = await waitFor(botonConfirmar, { timeout: 1000, interval: 100 });
    if (conf) realClick(conf);
    return (await haQuedadoOculto(u)) ? { ok: true, resultado: "oculto" }
      : { ok: false, error: "Studio no confirma que esté oculto" };
  }

  const AVISO_OCULTO_RE = /(?:usuario|espectador|user|usuari)[^.]{0,40}(?:ocultad|oculto|hidden|amagat)|(?:se ha ocultado|has ocultado|hidden from)/i;
  async function haQuedadoOculto(u) {
    const senal = await waitFor(() => {
      if (!sigueIgual(u)) return "ya no está";
      const aviso = [...document.querySelectorAll("tp-yt-paper-toast, ytcp-toast, ytcp-toast-manager, yt-notification-action-renderer, [role='alert'], [role='status']")]
        .find((x) => !esNuestro(x) && isVisible(x) && AVISO_OCULTO_RE.test(txt(x)));
      return aviso ? "aviso de Studio" : null;
    }, { timeout: 1000, interval: 100 });
    if (senal) return true;
    // Ultima comprobacion: a quien ya esta oculto el menu no le ofrece «Ocultar del canal».
    const menu = menuDe(u);
    if (!menu) return true;
    await cerrarMenus();
    realClick(menu);
    const abierto = await waitFor(() => menusAbiertos().length || null, { timeout: 2500, interval: 100 });
    await sleep(150);
    const sigue = Boolean(opcionOcultar());
    await cerrarMenus();
    return Boolean(abierto) && !sigue;
  }

  // La marca va atada al TEXTO del comentario: si Studio mete otro comentario en esa caja, quitarMarcasMovidas() la borra.
  function marcar(u, clase, texto) {
    u.unit.classList.add(clase);
    u.unit.setAttribute("data-yra2-texto", norm(u.texto));
    u.el.parentElement?.querySelector(`:scope > .${SCAM_TAG}`)?.remove();
    const tag = document.createElement("div");
    tag.className = SCAM_TAG;
    tag.textContent = texto;
    tag.setAttribute("data-yra2-texto", norm(u.texto));
    u.el.insertAdjacentElement("afterend", tag);
  }

  function quitarMarcasMovidas() {
    document.querySelectorAll(`.${SCAM_TAG}`).forEach((tag) => {
      const host = tag.previousElementSibling;
      if (!host || !host.matches?.(CT_SEL) || textoDe(host) !== tag.getAttribute("data-yra2-texto")) tag.remove();
    });
    document.querySelectorAll(`.${OCULTO}, .${SCAM_HIT}`).forEach((unit) => {
      const el = unit.matches?.(CT_SEL) ? unit : unit.querySelector(CT_SEL);
      if (!el || textoDe(el) !== unit.getAttribute("data-yra2-texto")) {
        unit.classList.remove(OCULTO, SCAM_HIT);
        unit.removeAttribute("data-yra2-texto");
      }
    });
  }

  function guardarOcultado(u, v, resultado) {
    let info = {};
    try { info = getVideoInfo(u.hilo); } catch { /* sin video */ }
    send({ type: "GUARDAR_OCULTADO", payload: { fila: { fecha: new Date().toISOString(), autor: u.autor, comentario: u.texto,
      tipo: v.tipo, motivo: v.motivo, video_id: info.videoId || "", video_titulo: info.title || "", resultado } } }, 30000).catch(() => {});
  }

  // «negativo» (v2.10.0, Sergi 02/11/2026): criticas despectivas o quejas sin un argumento concreto que contestar
  // («t enrrollas mucho y acabas diciendo k no se puede hacer na…», «Quita el pitido infernal por favor»). Se ocultan
  // del canal como el hate (decision de Sergi: «Ocultar del canal, como el hate»).
  const TIPOS_LIMPIEZA = { estafa: "estafa", hate: "hate", negativo: "negativo" };
  // Version del criterio de Claude: los veredictos guardados con otra version se vuelven a preguntar. Sin esto, lo que
  // Claude dio por «ok» con un criterio viejo se quedaria «ok» para siempre (el mismo fallo que el de la 2.7). Subirla
  // cada vez que cambie SCAM_SYSTEM en background.js.
  // 4 (17/11/2026): criticar o insultar a politicos y figuras publicas es ok; «negativo» solo si va contra Sergi o su
  // video (una opinion sobre el sistema o la politica, aunque no traiga argumento, es ok)
  // 5 (27/12/2026): quien ya habla con Sergi en el hilo puede pedirle contacto (WhatsApp, telefono) sin ser estafa
  const CRITERIO = 5;

  /* ── Limpieza v2.8.0 ─────────────────────────────────────────────────────
     Caso real (02/11/2026): con la 2.7.0 instalada seguian a la vista dos
     comentarios de «qevorum» y las respuestas del falso «@Sergi_Anḍres». Tres
     fallos de diseño de la 2.5-2.7, corregidos aqui:
     1. Solo limpiaba al terminar un «Responder con IA». Ahora tambien sola: a
        los ~5 s de abrir Studio y cada minuto, si Sergi no esta escribiendo
        (sin caja con texto, sin panel ni cuenta atras, sin foco en un campo).
     2. Recordaba como «revisado» todo lo que habia mirado (aunque fuera con
        reglas viejas o aunque no se pudiera ocultar) y no lo volvia a mirar
        nunca. Ahora las REGLAS se aplican a TODOS los comentarios en cada
        pasada (son gratis); lo unico que se recuerda es el veredicto de
        Claude (para no pagarlo dos veces) y lo ya ocultado de verdad.
     3. Los enjambres repiten un nombre («qevorum», «Bitensity»): ese nombre
        se recuerda (yraMarcas) y cualquier comentario que lo nombre se oculta
        aunque no diga «explotar». Claude devuelve la marca promocionada.
     Un comentario que no se ha podido ocultar se reintenta en la pasada
     siguiente (como mucho 3 veces al dia, v2.11.0). */
  const MARCAS_INICIALES = ["qevorum", "bitensity"];
  const MAX_GUARDADOS = 4000;
  const MARCAS_V = 2; // las marcas aprendidas antes de la 2.11.0 salian tambien de enjambres falsos: se parte de cero
  const DIA_MS = 86400000;
  const CADUCA_OK_MS = 14 * DIA_MS;
  const ALMACEN_VACIO = () => ({ yraVeredictos: {}, yraOcultados: [], yraMarcas: [], yraMarcasV: 0, yraIntentos: {},
    yraPendientesOcultar: {}, yraOcultadosHoy: { dia: "", n: 0 } });

  function hoyLocal(d = new Date()) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  async function leerAlmacen() {
    const alm = await leerLocal(ALMACEN_VACIO());
    const ahora = Date.now();
    if (alm.yraMarcasV !== MARCAS_V) {
      guardarLocal({ yraMarcasAntes: alm.yraMarcas }); // copia, por si hiciera falta mirar que habia
      alm.yraMarcas = [];
      alm.yraMarcasV = MARCAS_V;
    }
    alm.yraMarcas = [...new Set([...MARCAS_INICIALES, ...alm.yraMarcas.filter(marcaValida)])];
    // Un «ok» de Claude caduca a los 14 dias: si se equivoco, se vuelve a mirar.
    for (const [k, v] of Object.entries(alm.yraVeredictos)) {
      if (!v.d) v.d = ahora;
      else if (!TIPOS_LIMPIEZA[v.t] && ahora - v.d > CADUCA_OK_MS) delete alm.yraVeredictos[k];
    }
    for (const [k, v] of Object.entries(alm.yraPendientesOcultar)) if (ahora - Date.parse(v.fecha) > CADUCA_OK_MS) delete alm.yraPendientesOcultar[k];
    if (alm.yraOcultadosHoy?.dia !== hoyLocal()) alm.yraOcultadosHoy = { dia: hoyLocal(), n: 0 };
    return alm;
  }

  function guardarAlmacen(alm) {
    const podar = (o, max) => {
      const claves = Object.keys(o);
      if (claves.length > max) for (const k of claves.slice(0, claves.length - max)) delete o[k];
    };
    podar(alm.yraVeredictos, MAX_GUARDADOS);
    podar(alm.yraIntentos, 500);
    podar(alm.yraPendientesOcultar, 200);
    guardarLocal({ yraVeredictos: alm.yraVeredictos, yraOcultados: alm.yraOcultados.slice(-MAX_GUARDADOS), yraMarcas: alm.yraMarcas.slice(-300),
      yraMarcasV: alm.yraMarcasV, yraIntentos: alm.yraIntentos, yraPendientesOcultar: alm.yraPendientesOcultar, yraOcultadosHoy: alm.yraOcultadosHoy });
  }

  function intentosHoy(alm, clave) {
    const i = alm.yraIntentos[clave];
    return i && i.dia === hoyLocal() ? i.n : 0;
  }

  /* Indicador discreto abajo a la izquierda (decision de Sergi del 22/12/2026: «Arreglar y avisar»). Lo lee tambien la
     ronda (skill responder-comentarios): data-pendientes = marcados que siguen a la vista; data-saltados = sin contestar. */
  async function pintarEstado() {
    try {
      const { yraOcultadosHoy: h, yraPendientesOcultar: pend } = await leerLocal({ yraOcultadosHoy: { dia: "", n: 0 }, yraPendientesOcultar: {} });
      if (!state.active) return;
      const pendientes = Object.values(pend || {});
      const saltados = Object.values(state.saltados).filter((s) => hoyLocal(new Date(s.fecha)) === hoyLocal());
      let el = document.getElementById("yra2-estado");
      if (!el) { el = document.createElement("div"); el.id = "yra2-estado"; document.body.appendChild(el); }
      const texto = `Limpieza: ${h?.dia === hoyLocal() ? h.n : 0} ocultados hoy · ${pendientes.length} marcados siguen visibles · ${saltados.length} no respondidos`;
      if (el.textContent !== texto) el.textContent = texto;
      el.title = [...pendientes.map((x) => `Sigue visible: ${x.autor} (${x.tipo}) «${x.texto}»`),
        ...saltados.map((x) => `No respondido: ${x.autor} «${x.texto}» (${x.motivo})`)].join("\n");
      el.setAttribute("data-pendientes", JSON.stringify(pendientes));
      el.setAttribute("data-saltados", JSON.stringify(saltados));
    } catch (e) { warn("indicador:", e.message); }
  }

  function escaparRe(t) {
    return String(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  const reMarca = new Map();
  function marcaNombrada(texto, marcas) {
    const t = String(texto || "");
    return marcas.find((m) => {
      if (!m) return false;
      if (!reMarca.has(m)) reMarca.set(m, rx(escaparRe(m)));
      return reMarca.get(m).test(t);
    }) || null;
  }

  function anadirMarca(alm, marca) {
    const m = String(marca || "").trim().toLowerCase();
    if (!marcaValida(m) || alm.yraMarcas.includes(m)) return false;
    alm.yraMarcas.push(m);
    return true;
  }

  // Sergi no esta escribiendo ni revisando nada: se pueden abrir menus de Studio sin molestar.
  function puedeLimpiarSolo() {
    return !state.busy && !state.limpiando && sergiNoEscribe();
  }

  function sergiNoEscribe() {
    if (document.querySelector(".yra2-panel, .yra2-countdown")) return false;
    if (visibleFields().some((f) => fieldText(f).trim())) return false;
    const a = document.activeElement;
    if (a && a.matches?.("textarea, input, [contenteditable='true']") && !esNuestro(a)) return false;
    return true;
  }

  async function limpiezaAutomatica() {
    if (!state.active || state.limpiando || state.cfg?.limpieza === false) return;
    state.limpiando = true;
    try {
      const alm = await leerAlmacen();
      const ocultados = new Set(alm.yraOcultados);
      const todas = scamUnits().filter((u) => u.texto && !esPropio(u.autor));
      const candidatos = todas.filter((u) => !ocultados.has(claveComentario(u)) && !u.unit.classList.contains(OCULTO)
        && intentosHoy(alm, claveComentario(u)) < 3);
      if (!candidatos.length) return;

      // 1. Reglas, sobre TODOS los candidatos, en cada pasada.
      const veredicto = new Map();
      const regla = (u) => {
        if (suplantaASergi(u.autor)) return `suplanta a Sergi (${u.autor})`;
        const marca = marcaNombrada(u.texto, alm.yraMarcas);
        if (marca) return `nombra «${marca}», un token de un enjambre de estafa`;
        return scamReglas(u.texto, u.conversa);
      };
      for (const u of candidatos) u.conversa = conversaConSergi(u);
      // Un veredicto dado ANTES de que Sergi le contestara no vale: entonces no se sabia que hablaba con el.
      const yaVisto = (u) => {
        const g = alm.yraVeredictos[claveComentario(u)];
        return g && g.v === CRITERIO && (!u.conversa || g.c) ? g : null;
      };
      for (const u of candidatos) {
        const m = regla(u);
        if (m) veredicto.set(u.id, { tipo: "estafa", motivo: m });
      }

      // 2. Lo que ya vio Claude (veredicto guardado), sin volver a preguntar.
      for (const u of candidatos) {
        if (veredicto.has(u.id)) continue;
        const g = yaVisto(u);
        if (g && TIPOS_LIMPIEZA[g.t]) veredicto.set(u.id, { tipo: g.t, motivo: g.m || "lo detecta Claude" });
      }

      // 3. Claude, solo para lo que nunca ha visto.
      const dudosos = candidatos.filter((u) => !veredicto.has(u.id) && !yaVisto(u));
      let fallo = "";
      for (let i = 0; i < dudosos.length; i += 40) {
        const lote = dudosos.slice(i, i + 40);
        const res = await send({
          type: "CLASSIFY_COMMENTS",
          payload: { items: lote.map((u) => ({ id: u.id, autor: u.autor, texto: u.texto.slice(0, 600), padre: u.padre.slice(0, 150),
            conversa: Boolean(u.conversa) })) },
        }, 120000);
        if (!res?.ok) { fallo = res?.error || "sin respuesta"; break; }
        const porId = new Map((res.items || []).filter(Boolean).map((v) => [v.id, v]));
        for (const u of lote) {
          const v = porId.get(u.id);
          if (!v) continue;
          alm.yraVeredictos[claveComentario(u)] = { t: v.tipo || "ok", m: String(v.motivo || "").slice(0, 120), v: CRITERIO, d: Date.now(),
            ...(u.conversa ? { c: 1 } : {}) };
          if (TIPOS_LIMPIEZA[v.tipo]) {
            veredicto.set(u.id, { tipo: v.tipo, motivo: String(v.motivo || "lo detecta Claude") });
            // La marca que da Claude solo vale si el comentario la nombra de verdad.
            if (v.tipo === "estafa" && v.marca && marcaNombrada(u.texto, [String(v.marca).trim().toLowerCase()])) anadirMarca(alm, v.marca);
          }
        }
      }
      if (fallo) {
        log("Limpieza: Claude no ha podido revisar los dudosos (se reintenta la próxima vez):", fallo);
        if (Date.now() - (state.avisoClasificar || 0) > 600000) {
          state.avisoClasificar = Date.now();
          toast(`La limpieza no ha podido revisar ${dudosos.length} comentarios (${fallo}). Lo reintenta sola.`, "warn");
        }
      }

      // 4. Enjambre: solo con una señal de estafa dentro del grupo. 5. Una marca aprendida caza a los demas que la nombran.
      const conSenal = new Set([...veredicto].filter(([, v]) => v.tipo === "estafa").map(([id]) => id));
      const idsCand = new Set(candidatos.map((u) => u.id));
      const { ids, nombres } = scamEnjambre(todas, conSenal);
      for (const [id, motivo] of ids) if (idsCand.has(id) && !veredicto.has(id)) veredicto.set(id, { tipo: "estafa", motivo });
      for (const n of nombres) anadirMarca(alm, n);
      for (const u of candidatos) {
        if (veredicto.has(u.id)) continue;
        const marca = marcaNombrada(u.texto, alm.yraMarcas);
        if (marca) veredicto.set(u.id, { tipo: "estafa", motivo: `nombra «${marca}», un token de un enjambre de estafa` });
      }
      guardarAlmacen(alm); // los veredictos se guardan ya: si Studio se recarga a media limpieza no se pagan otra vez

      // De abajo arriba: al ocultar a quien abre un hilo, Studio quita el menu de las respuestas que cuelgan de el (76 «no
      // encuentro el menú ⋮» en la auditoria).
      const hits = candidatos.filter((u) => veredicto.has(u.id)).reverse();
      const hechos = { estafa: 0, hate: 0, negativo: 0 };
      if (hits.length) {
        if (state.busy || state.enCola || !sergiNoEscribe()) { log("Limpieza aplazada: hay una respuesta en curso"); return; }
        state.busy = true;
        state.ocultando = true;
        const autoresOcultos = new Set();
        try {
          await esperarCalma();
          for (const h of hits) {
            if (state.enCola || !sergiNoEscribe()) { log("Limpieza: se aparta, sigue en la próxima pasada"); break; }
            const v = veredicto.get(h.id);
            await esperarCalma(400, 3000);
            const u = resolverActual(h);
            if (!u) { log("Limpieza: ya no veo el comentario, se reintenta", h.autor); continue; }
            const r = await ocultarDelCanal(u, autoresOcultos.has(u.autor));
            if (r.reintentar) { log("Limpieza:", r.error, "· se reintenta", h.autor); continue; }
            const k = claveComentario(u);
            const ficha = { autor: u.autor, texto: norm(u.texto).slice(0, 160), tipo: v.tipo, motivo: v.motivo, fecha: new Date().toISOString() };
            if (r.ok) {
              hechos[v.tipo]++;
              autoresOcultos.add(u.autor);
              alm.yraOcultados.push(k);
              alm.yraOcultadosHoy.n++;
              delete alm.yraPendientesOcultar[k];
              delete alm.yraIntentos[k];
              marcar(u, OCULTO, `🧹 Oculto del canal · ${v.tipo}: ${v.motivo}`);
              guardarOcultado(u, v, r.resultado);
            } else {
              const avisado = alm.yraIntentos[k]?.avisado;
              alm.yraIntentos[k] = { dia: hoyLocal(), n: intentosHoy(alm, k) + 1, avisado: true };
              alm.yraPendientesOcultar[k] = { ...ficha, fecha: alm.yraPendientesOcultar[k]?.fecha || ficha.fecha };
              marcar(u, SCAM_HIT, `🚫 ${v.tipo}: ${v.motivo} · no lo he podido ocultar (${r.error}); lo reintento`);
              warn("Limpieza:", r.error, u.autor);
              if (!avisado) guardarOcultado(u, v, `error: ${r.error}`); // una fila por comentario, no una por intento
            }
            guardarAlmacen(alm); // tras cada uno: una recarga a medias no repite el trabajo
          }
        } finally {
          state.ocultando = false;
          releaseBusy();
          pintarEstado();
        }
      }
      const total = hechos.estafa + hechos.hate + hechos.negativo;
      log("Limpieza", { mirados: candidatos.length, aClaude: dudosos.length, estafa: hechos.estafa, hate: hechos.hate, negativo: hechos.negativo,
        marcas: alm.yraMarcas.join(", "), fallo });
      if (total) {
        toast(`🧹 ${total} ocultado${total === 1 ? "" : "s"} del canal` +
          ` (${[hechos.estafa ? `${hechos.estafa} estafa` : "", hechos.hate ? `${hechos.hate} hate` : "",
            hechos.negativo ? `${hechos.negativo} negativo${hechos.negativo === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ")}).`, "ok");
      }
    } catch (err) {
      warn("Limpieza:", err);
    } finally {
      state.limpiando = false;
    }
  }

  /* ==========================================================================
     11. APRENDIZAJE  —  cada respuesta publicada se guarda (v2.4.0)
     --------------------------------------------------------------------------
     Peticion de Sergi (26/10/2026): «cada comentario que respondo yo de forma
     manual, o te edito o te toco algo, que te lo guardes para que vayamos
     mejorando el modelo». Se guarda (en el motor de BD VIDEOS, pestaña
     YOUTUBE_RESPUESTAS, via background.js) cada respuesta que sale de Studio:
       - a_mano: la escribe Sergi en la caja de Studio y pulsa su «Responder»
       - editada: la propuso la IA y Sergi la cambio antes de publicar
       - ia: la de la IA tal cual
     Antes de escribir, background.js mete en el prompt las respuestas reales
     mas parecidas al comentario y las reglas del documento modelo.
     ========================================================================== */

  function guardarRespuesta(fila) {
    if (!fila || !String(fila.respuesta_final || "").trim()) return;
    if (fila.respondido_a) {
      state.destinos[claveDestino(fila.respondido_a, fila.respuesta_final)] = fila.respondido_a;
      const claves = Object.keys(state.destinos);
      if (claves.length > 500) for (const k of claves.slice(0, claves.length - 500)) delete state.destinos[k];
      guardarLocal({ yraDestinos: state.destinos });
    }
    const id = `Y${Date.now()}${Math.floor(Math.random() * 1000)}`;
    send({ type: "GUARDAR_RESPUESTA", payload: { fila: { id, fecha: new Date().toISOString(), fuente: "extension", ...fila } } }, 30000)
      .then((r) => log("Respuesta guardada para aprender", { tipo: fila.tipo, r }))
      .catch(() => {});
  }

  // Autor del comentario principal de una fila (o de una unidad de comentario).
  function autorDeFila(scope) {
    try { return scamAutor(scope) || ""; } catch { return ""; }
  }

  // El comentario al que contesta una caja de respuesta abierta: el ultimo
  // comentario del hilo que esta ANTES del campo en el documento (vale para
  // responder al principal y para responder a una respuesta).
  function comentarioDeCaja(field) {
    const row = unidadDe(field);
    const textos = [...row.querySelectorAll("#content-text, [id='content-text']")]
      .filter((el) => !esNuestro(el) && (el.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING));
    const el = textos[textos.length - 1];
    const id = getCommentId(row) || "";
    if (!el) return { row, id, texto: extractCommentText(row) || "", autor: autorDeFila(row) };
    let unit = el;
    while (unit.parentElement && unit.parentElement !== row &&
           ![...unit.parentElement.querySelectorAll("#content-text, [id='content-text']")].some((x) => x !== el)) unit = unit.parentElement;
    return { row, id, texto: textWithEmoji(el) || txt(el), autor: autorDeFila(unit) || autorDeFila(row) };
  }

  // Clic en el boton de ENVIAR de una caja de Studio con texto, que no ha
  // pulsado la extension: respuesta escrita (o retocada) a mano. Se guarda
  // solo cuando se confirma que se ha enviado (la caja se cierra o se vacia).
  function onClickEnviar(e) {
    if (state.publicando) return;
    const t = e.target;
    if (!t || !t.closest || esNuestro(t)) return;
    for (const field of visibleFields()) {
      const texto = fieldText(field).trim();
      if (!texto) continue;
      const sub = findSubmitButton(field, null, unidadDe(field));
      if (!sub || !(sub === t || sub.contains(t) || t.contains(sub))) continue;
      const ctx = comentarioDeCaja(field);
      const ia = state.textoIA && state.textoIA.field === field ? state.textoIA.texto : "";
      const info = getVideoInfo(ctx.row);
      let n = 0;
      const timer = setInterval(() => {
        n++;
        const enviado = !field.isConnected || !isVisible(field) || !fieldText(field).trim();
        if (!enviado && n < 40) return;
        clearInterval(timer);
        if (!enviado) { log("Respuesta a mano: no se ha confirmado el envio, no se guarda"); return; }
        guardarRespuesta({ comentario: ctx.texto, autor: ctx.autor, respondido_a: ctx.id, video_id: info.videoId, video_titulo: info.title,
          respuesta_ia: ia, respuesta_final: texto, tipo: ia && norm(ia) !== norm(texto) ? "editada" : ia ? "ia" : "a_mano" });
        if (ia) state.textoIA = null;
      }, 250);
      return;
    }
  }

  /* ── Actualizacion sola (v2.7.0) ──────────────────────────────────────────
     Las versiones nuevas se copian directamente en la carpeta que carga Chrome.
     Cada ~2 minutos, si no hay nada en curso, se pide al proceso de fondo que
     compare su version con la del manifest.json de la carpeta; si cambia, se
     recarga. Esta pestaña se queda entonces con el codigo viejo desconectado:
     se avisa una vez para recargar Studio. */
  let avisadoRecarga = false;
  function vigilarVersion(ciclo) {
    if (!chrome.runtime?.id) {
      if (!avisadoRecarga) {
        avisadoRecarga = true;
        try { toast("La extensión se ha actualizado: pulsa Ctrl+R para recargar Studio.", "warn"); } catch { /* nada */ }
      }
      return;
    }
    if (ciclo % 48 === 0 && !state.busy && !state.limpiando) send({ type: "COMPROBAR_VERSION" }, 10000).catch(() => {});
    // Limpieza sola (v2.8.0): a los ~5 s de abrir Studio y luego cada minuto, si Sergi no esta escribiendo.
    if (ciclo % 24 === 2 && state.cfg?.limpieza !== false && puedeLimpiarSolo()) limpiezaAutomatica();
  }

  /* ── Escape global: cierra panel y cancela cuenta atras ─────────────────── */
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (state.abort) { state.abort(); return; }
    document.querySelectorAll(".yra2-panel").forEach((p) => p.remove());
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    getSettings().then((c) => { state.cfg = c; });
  });

  /* ── 11. AUDIENCIA MENSUAL (v2.6.0) — STATS AC IA ─────────────────────────
     YouTube no da la «Audiencia mensual» por su API: solo la enseña en Studio → Estadísticas → Audiencia.
     Cuando esa pantalla está abierta, la cifra se lee y se manda al motor (pestaña _CAPTURAS de STATS AC IA),
     que la apunta en la semana. No hay que pulsar nada. «90,6 mil» = 90.600; «1,2 M» = 1.200.000. */
  function leerAudienciaMensual() {
    if (!/\/analytics\//.test(location.pathname)) return null;
    const texto = (document.body.innerText || "").replace(/\u00a0/g, " ");
    const m = texto.match(/(?:Audiencia mensual|Audiència mensual|Monthly audience)\s*\n?\s*([\d.,]+)\s*(mil|k|m|mill\.?|millones)?(?![a-zà-ú])/i);
    if (!m) return null;
    const suf = (m[2] || "").toLowerCase();
    let n;
    if (suf) {
      const x = parseFloat(m[1].includes(",") ? m[1].replace(/\./g, "").replace(",", ".") : m[1]);
      n = x * (suf === "mil" || suf === "k" ? 1e3 : 1e6);
    } else {
      n = Number(m[1].replace(/[^\d]/g, ""));
    }
    return Number.isFinite(n) && n >= 1000 ? Math.round(n) : null;
  }
  let audienciaEnviada = 0;
  setInterval(async () => {
    if (Date.now() - audienciaEnviada < 60000) return;
    const n = leerAudienciaMensual();
    if (!n) return;
    audienciaEnviada = Date.now();
    try { await chrome.runtime.sendMessage({ type: "GUARDAR_AUDIENCIA", payload: { valor: n, url: location.href } }); }
    catch (e) { /* la extensión se ha recargado: lo intenta otra vez dentro de un minuto */ }
  }, 5000);

  /* ── Arranque ───────────────────────────────────────────────────────────── */
  watchRoute();
  log("Cargado. Vigilando ruta.");
})();
