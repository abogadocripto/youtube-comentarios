/* Banco de pruebas: reproduce el comportamiento observable de YouTube Studio
   (Angular habilita el boton de enviar solo cuando registra el input) y ejecuta
   el content.js real contra el. */

const { JSDOM } = require("jsdom");
const fs = require("fs");

function buildStudio({ rows = 3, angularRegistersInput = true, openDelay = 300, submitStartsEnabled = false, campoExtra = false, soloPuntero = false, clicSinRegistro = false, campoTextarea = false, respuestaPrevia = false, sinBotonLike = false, sinBotonCancelar = false, comentarios = null, sinMiniaturaEn = [], miniaturaFuera = false, url = "https://studio.youtube.com/channel/UCabc/comments/inbox", casillas = false, autores = null, respuestas = null, sinOcultar = false, confirmarOcultar = false, reciclar = false } = {}) {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body><div id="app"></div></body></html>`,
    { url, pretendToBeVisual: true, runScripts: "outside-only" }
  );
  const { window } = dom;
  const doc = window.document;

  // jsdom no hace layout: todo mediria 0x0 y isVisible() lo descartaria.
  window.Element.prototype.getBoundingClientRect = function () {
    if (this.hasAttribute("data-invisible")) return { width: 0, height: 0, top: 0, left: 0, bottom: 0, right: 0 };
    return { width: 200, height: 40, top: 10, left: 10, bottom: 50, right: 210 };
  };
  Object.defineProperty(window.HTMLElement.prototype, "offsetHeight", { get() { return this.hasAttribute("data-invisible") ? 0 : 60; }, configurable: true });

  // execCommand no existe en jsdom. Reproducimos lo esencial: opera sobre el
  // elemento con foco y emite un evento input, que es lo que dispara Angular.
  doc.execCommand = (cmd, ui, value) => {
    const el = doc.activeElement;
    if (!el || el.getAttribute("contenteditable") !== "true") return false;
    if (cmd === "delete") { el.textContent = ""; }
    else if (cmd === "insertText") { el.textContent = (el.textContent || "") + value; }
    else if (cmd === "selectAll") { /* no-op */ }
    else return false;
    if (angularRegistersInput) el.dispatchEvent(new window.Event("input", { bubbles: true }));
    return true;
  };

  const app = doc.getElementById("app");
  // `comentarios` permite fijar los textos de las filas (p.ej. para probar
  // comentarios de solo emoticonos o elogios cortos).
  const comments = comentarios || [
    "Muy buenos directos, muchas gracias por compartir tu conocimiento y ayudarnos tanto!",
    "Si pido un prestamo con mis tokens como colateral, ese fiat, no tributa?",
    "Se escucha con un poco de eco. Pero muy bien",
  ];

  // sinMiniaturaEn: filas cuya miniatura aun no tiene src (carga diferida de
  // Studio) y cuyo enlace al video no se ha renderizado. Es el caso real en
  // que la extension se quedaba con el video de OTRA fila.
  const miniatura = (i) => sinMiniaturaEn.includes(i)
    ? `<img data-lazy="1" />`
    : `<a href="https://studio.youtube.com/video/VID${i}0000000/comments">ver</a>
      <img src="https://i.ytimg.com/vi/VID${i}0000000/hq.jpg" />`;

  // casillas: la casilla de seleccion de Studio en cada comentario (principal y
  // respuestas), con el aria-checked que alterna al pulsarla.
  const cbHtml = () => '<ytcp-checkbox-lit class="cb" role="checkbox" aria-checked="false"><div class="box"></div></ytcp-checkbox-lit>';

  const abrirMenu = (info) => {
    doc.querySelectorAll(".menu-sim").forEach((m) => m.remove());
    const m = doc.createElement("tp-yt-paper-listbox");
    m.className = "menu-sim";
    m.innerHTML = '<tp-yt-paper-item>Buscar comentarios similares</tp-yt-paper-item><tp-yt-paper-item class="quitar">Quitar</tp-yt-paper-item>' +
      '<tp-yt-paper-item>Denunciar</tp-yt-paper-item><tp-yt-paper-item>Añadir como usuario aprobado</tp-yt-paper-item>' +
      (sinOcultar ? "" : info.dataset.oculto ? '<tp-yt-paper-item>Mostrar usuario en el canal</tp-yt-paper-item>' : '<tp-yt-paper-item class="ocultar">Ocultar del canal</tp-yt-paper-item>');
    doc.body.appendChild(m);
    m.querySelector(".quitar").addEventListener("click", () => { info.dataset.quitado = "1"; m.remove(); });
    m.querySelector(".ocultar")?.addEventListener("click", () => {
      m.remove();
      // A quien se oculta DE VERDAD: el autor que hay en la caja en el momento de pulsar (Studio oculta al usuario, no la caja).
      const quien = () => (info.querySelector("[id='author-text']")?.textContent || "").trim();
      (doc.__ocultados = doc.__ocultados || []);
      if (!confirmarOcultar) { info.dataset.oculto = "1"; doc.__ocultados.push(quien()); return; }
      const d = doc.createElement("tp-yt-paper-dialog");
      d.innerHTML = '<div>¿Ocultar a este usuario?</div><ytcp-button class="cancelar-d"><button>Cancelar</button></ytcp-button>' +
        '<ytcp-button class="conf-d"><button>Ocultar</button></ytcp-button>';
      doc.body.appendChild(d);
      d.querySelector(".conf-d button").addEventListener("click", () => { info.dataset.oculto = "1"; doc.__ocultados.push(quien()); d.remove(); });
      d.querySelector(".cancelar-d button").addEventListener("click", () => d.remove());
    });
  };
  doc.addEventListener("keydown", (e) => { if (e.key === "Escape") doc.querySelectorAll(".menu-sim").forEach((m) => m.remove()); });

  for (let i = 0; i < rows; i++) {
    const thread = doc.createElement("ytcp-comment-thread");
    thread.dataset.row = String(i);
    thread.setAttribute("comment-id", `Ugx-comment-${i}`);
    thread.innerHTML = `
      <ytcp-comment-info>
        ${casillas ? cbHtml() : ""}
        <a id="author-text"><span>${autores ? autores[i % autores.length] : `@usuario${i}`}</span></a>
        <div id="content-text">${comments[i % comments.length]}</div>
      </ytcp-comment-info>

      <div class="comment-actions">
        <ytcp-button class="open-reply"><button>Responder</button></ytcp-button>
        <span class="video-title">Europa quiere PROHIBIR las wallets</span>
        ${sinBotonLike ? "" : '<ytcp-icon-button class="like-btn" aria-label="Me gusta"><button></button></ytcp-icon-button>'}
        <ytcp-icon-button class="more" aria-label="Acciones"><button></button></ytcp-icon-button>
      </div>
      ${(respuestas && respuestas[i] || []).map(([autor, texto]) => `
      <div class="reply-item">
        <ytcp-comment-info>
          ${casillas ? cbHtml() : ""}
          <a id="author-text"><span>${autor}</span></a>
          <div id="content-text">${texto}</div>
          <ytcp-icon-button class="more" aria-label="Acciones"><button></button></ytcp-icon-button>
        </ytcp-comment-info>
      </div>`).join("")}
      ${respuestaPrevia ? `
      <div class="existing-reply">
        <div id="content-text">Una respuesta que ya publique hace tiempo, gracias por preguntar!</div>
        <div class="comment-actions">
          <ytcp-button class="open-reply-existing"><button>Responder</button></ytcp-button>
        </div>
      </div>` : ""}
      ${miniaturaFuera ? "" : miniatura(i)}
    `;
    // miniaturaFuera reproduce un DOM en el que la miniatura y el enlace del
    // video NO cuelgan del hilo sino de un envoltorio hermano (fila =
    // envoltorio > [hilo, miniatura]). La extension debe aceptar ese
    // envoltorio (no contiene otras filas) y pararse en la lista.
    if (miniaturaFuera) {
      const fila = doc.createElement("div");
      fila.className = "fila-envoltorio";
      fila.appendChild(thread);
      const caja = doc.createElement("div");
      caja.className = "miniatura";
      caja.innerHTML = miniatura(i);
      fila.appendChild(caja);
      app.appendChild(fila);
    } else {
      app.appendChild(thread);
    }

    // Menu ⋮ de cada comentario: el de la barra de acciones es del comentario principal; el de cada respuesta,
    // de esa respuesta. «Ocultar del canal» marca data-oculto en su ytcp-comment-info; «Quitar», data-quitado.
    thread.querySelectorAll(".more").forEach((more) => {
      const info = more.closest("ytcp-comment-info") || thread.querySelector("ytcp-comment-info");
      more.addEventListener("click", () => abrirMenu(info));
    });

    thread.querySelectorAll("ytcp-checkbox-lit.cb").forEach((cb) => cb.addEventListener("click", () => {
      cb.setAttribute("aria-checked", cb.getAttribute("aria-checked") === "true" ? "false" : "true");
    }));

    thread.querySelector(".like-btn button")?.addEventListener("click", () => {
      thread.dataset.liked = "1";
    });

    // Al pulsar Responder, Studio monta la caja: campo + Cancelar + Responder
    // (este ultimo deshabilitado hasta que el modelo registra texto).
    const abrir = () => {
      if (thread.querySelector(".reply-box")) return;
      setTimeout(() => {
        const box = doc.createElement("div");
        box.className = "reply-box";
        // campoTextarea reproduce el DOM real confirmado con diagnostico-dom.js:
        // un <textarea> dentro de ytcp-commentbox, no un contenteditable. El
        // boton de enviar real NO lleva id="submit-button" (solo texto
        // "Responder"), asi que aqui tampoco se le pone: hay que ejercitar
        // la misma ruta de busqueda por texto que usara la extension real.
        // sinBotonCancelar reproduce un caso real: Studio a veces no expone
        // ningun boton reconocible como "Cancelar" (texto/aria-label distinto,
        // o ausente). El unico cierre posible entonces es la tecla Escape,
        // manejada por Angular en el propio campo o un ancestro suyo -nunca
        // en `document`-, que es justo lo que este modo ejercita.
        const botonCancelar = sinBotonCancelar ? "" : '<ytcp-button class="cancel"><button>Cancelar</button></ytcp-button>';
        box.innerHTML = campoTextarea ? `
          <ytcp-commentbox>
            <textarea id="textarea" placeholder="Añade una respuesta..."></textarea>
          </ytcp-commentbox>
          ${botonCancelar}
          <ytcp-button class="submit-real" ${submitStartsEnabled ? "" : "disabled"}><button>Responder</button></ytcp-button>
        ` : `
          <ytcp-mentionable-textarea>
            ${campoExtra ? '<div class="mention-overlay" contenteditable="true"></div>' : ""}
            <div id="contenteditable-root" contenteditable="true"></div>
          </ytcp-mentionable-textarea>
          ${botonCancelar}
          <ytcp-button class="submit-real" ${submitStartsEnabled ? "" : "disabled"}><button>Responder</button></ytcp-button>
        `;
        // La caja de respuesta se inserta pegada al comentario principal
        // (justo despues de su barra de acciones), no al final del hilo:
        // asi es como se ve en Studio real. Con respuestaPrevia:true, esto
        // deja el boton "Responder" sin pulsar de la respuesta YA publicada
        // despues del campo nuevo en el orden del documento -exactamente el
        // escenario del hallazgo de revision sobre findSubmitButton().
        const anclaje = thread.querySelector(".comment-actions");
        anclaje.after(box);
        const field = campoTextarea ? box.querySelector("textarea") : box.querySelector("#contenteditable-root");
        // Ningun modo pone ya id="submit-button": el DOM real confirmado con
        // diagnostico-dom.js nunca lo tiene (hallazgo de revision: el
        // harness en modo contenteditable si lo ponia, asi que la mayoria de
        // pruebas ejercitaban el fast-path por id de buscarBotonEnviar() en
        // vez de la busqueda real por texto/aria-label que usa produccion).
        const submit = box.querySelector(".submit-real");
        const valorCampo = () => (campoTextarea ? field.value : field.textContent) || "";

        field.addEventListener("input", () => {
          // En modo contenteditable, angularRegistersInput ya se aplica en el
          // mock de execCommand (el evento ni se dispara). En modo textarea
          // nuestro propio codigo SI dispara el evento 'input' siempre, asi
          // que aqui se reproduce "el framework no lo registra" ignorandolo.
          if (!angularRegistersInput) return;
          if (valorCampo().trim()) submit.removeAttribute("disabled");
          else submit.setAttribute("disabled", "");
        });
        submit.querySelector("button").addEventListener("click", () => {
          if (submit.hasAttribute("disabled")) return;
          if (clicSinRegistro) {
            // Simula un fallo silencioso de Studio: el clic vacia el campo
            // (por ejemplo, un repintado de Angular) pero no publica nada de
            // verdad. La caja sigue ahi, y el boton de enviar sigue
            // conectado, visible y habilitado: nada lo deshabilita, porque
            // no hay ninguna publicacion real en curso.
            if (campoTextarea) field.value = ""; else field.textContent = "";
            return;
          }
          thread.dataset.published = valorCampo();
          box.remove();
          // reciclar: como Studio con el filtro «Sin responder», el comentario respondido sale de la lista y los de
          // debajo SUBEN A LAS MISMAS CAJAS (texto y autor de cada caja pasan a ser los de la siguiente).
          if (reciclar) setTimeout(() => {
            const hilos = [...doc.querySelectorAll("ytcp-comment-thread")];
            const k = hilos.indexOf(thread);
            for (let j = k; j < hilos.length; j++) {
              const a = hilos[j].querySelector("ytcp-comment-info"), b = hilos[j + 1]?.querySelector("ytcp-comment-info");
              a.querySelector("[id='content-text']").textContent = b ? b.querySelector("[id='content-text']").textContent : "";
              a.querySelector("[id='author-text'] span").textContent = b ? b.querySelector("[id='author-text'] span").textContent : "";
            }
            hilos[hilos.length - 1].remove();
          }, 450);
        });
        if (sinBotonCancelar) {
          // Simula el listener real de Angular: atado al CAMPO (o a un
          // ancestro suyo), nunca a `document`. Solo responde a Escape
          // despachado sobre el propio campo (o que burbujee desde el),
          // exactamente como lo haria un usuario real pulsando la tecla.
          field.addEventListener("keydown", (e) => { if (e.key === "Escape") box.remove(); });
        } else {
          box.querySelector(".cancel button").addEventListener("click", () => box.remove());
        }
      }, openDelay);
    };
    // soloPuntero reproduce los componentes de Studio que reaccionan al gesto
    // (mousedown) y no al click suelto.
    thread.querySelector(".open-reply").addEventListener(soloPuntero ? "mousedown" : "click", abrir);
  }

  return { dom, window, doc };
}

function installChromeMock(window, { reply, transcriptOk = true, cfg = {}, mudo = null, apiKeyMissing = false, scamVeredictos = null, scamFalla = false }) {
  const settings = {
    apiKey: apiKeyMissing ? "" : "sk-ant-test", model: "claude-sonnet-4-6", extendedThinking: true,
    extraContext: "", customInstructions: "", mode: "auto", countdown: 0,
    requireTranscript: true, debug: false, ...cfg,
  };
  const calls = [];
  const payloads = []; // { type, payload } de cada mensaje, para inspeccionar p.ej. el videoId pedido
  window.chrome = {
    runtime: {
      id: "yra-pruebas", // en Chrome siempre existe; sin el, la extension cree que se ha actualizado y deja de escanear
      lastError: null,
      sendMessage: (msg, cb) => {
        calls.push(msg.type);
        payloads.push({ type: msg.type, payload: msg.payload });
        if (mudo && mudo.includes(msg.type)) return; // nunca contesta: simula el SW dormido
        setTimeout(() => {
          // `reply` puede ser un string fijo o una funcion (payload) => string,
          // para simular que el modelo responde distinto segun el payload
          // (p.ej. mas breve cuando recibe payload.acortar).
          if (msg.type === "GENERATE_REPLY") {
            const texto = typeof reply === "function" ? reply(msg.payload) : reply;
            cb(texto && typeof texto === "object" ? { ok: true, ...texto } : { ok: true, reply: texto }); // { saltar, motivo } tambien
          }
          else if (msg.type === "FETCH_TRANSCRIPT")
            cb(transcriptOk ? { ok: true, text: "transcripcion simulada ".repeat(40), source: "watch" }
                            : { ok: false, reason: "el video no expone pistas de subtitulos" });
          else if (msg.type === "INSERT_MAIN") cb({ ok: false, error: "no disponible en el banco" });
          else if (msg.type === "GUARDAR_RESPUESTA") cb({ ok: true, guardada: true });
          else if (msg.type === "CLASSIFY_SCAMS" || msg.type === "CLASSIFY_COMMENTS") {
            // scamVeredictos: funcion (item) => "estafa" | "hate" | null; por defecto todo es ok.
            if (scamFalla) cb({ ok: false, error: "API caida en el banco" });
            else cb({ ok: true, items: msg.payload.items.map((it) => ({ id: it.id, tipo: (scamVeredictos && scamVeredictos(it)) || "ok", motivo: "lo dice el modelo" })) });
          }
          else if (msg.type === "GUARDAR_OCULTADO") cb({ ok: true, guardada: true });
          // El content script real ya no pide la key en si (ver DEFAULTS de
          // content.js): solo comprueba su presencia con este mensaje.
          else if (msg.type === "HAS_API_KEY") cb({ ok: true, has: !!settings.apiKey });
          else cb({ ok: true });
        }, 10);
      },
    },
    storage: {
      local: { get: (d, cb) => cb({ ...d, ...settings }), set: (o, cb) => { Object.assign(settings, o); cb && cb(); } },
      onChanged: { addListener: () => {} },
    },
  };
  window.navigator.clipboard = { writeText: async () => {} };
  return { calls, payloads, settings };
}

/* DOM REAL de Studio (mirado el 23/12/2026): cada comentario, el que abre el hilo y cada respuesta, es un <ytcp-comment
   comment-id> con su autor, su texto, su «Responder», su ⋮ y su caja (#reply-dialog-container); el menu ⋮ es UN
   tp-yt-paper-dialog#action-menu-dialog que se rellena al abrirlo; #main-menu es el menu lateral.
   hilos: [{ id, autor, texto, hace, sinResponder, respuestas: [{…}] }]
   ocultarNoHace: el clic en «Ocultar del canal» no tiene efecto · lento: ms que tarda en salir la respuesta
   alAbrirCaja(doc) / alEscribir(doc): ganchos para que la lista se mueva a mitad del flujo. */
function buildStudioReal({ hilos, openDelay = 150, lento = 0, ocultarNoHace = false, cajaSuelta = false, alAbrirCaja = null, url = "https://studio.youtube.com/channel/UCabc/comments/inbox" }) {
  const dom = new JSDOM(`<!DOCTYPE html><html><body><ul id="main-menu" role="menu"><li role="menuitem">Ocultar del canal</li></ul><div id="app"></div></body></html>`,
    { url, pretendToBeVisual: true, runScripts: "outside-only" });
  const { window } = dom;
  const doc = window.document;
  window.Element.prototype.getBoundingClientRect = function () {
    const no = this.closest("[data-invisible]");
    return no ? { width: 0, height: 0, top: 0, left: 0, bottom: 0, right: 0 } : { width: 200, height: 40, top: 10, left: 10, bottom: 50, right: 210 };
  };
  Object.defineProperty(window.HTMLElement.prototype, "offsetHeight", { get() { return this.closest("[data-invisible]") ? 0 : 60; }, configurable: true });
  // El motor de selectores de jsdom se lia con los id repetidos (Studio repite todos); con [id='x'] no.
  for (const proto of [window.Element.prototype, window.Document.prototype]) for (const f of ["querySelector", "querySelectorAll"]) {
    const orig = proto[f];
    proto[f] = function (sel) { return orig.call(this, String(sel).replace(/#([A-Za-z][\w-]*)/g, "[id='$1']")); };
  }
  doc.execCommand = () => false;
  doc.__publicadas = []; // { en: comment-id, texto }
  doc.__ocultados = [];
  const ocultos = new Set();
  const app = doc.getElementById("app");
  if (cajaSuelta) app.innerHTML = '<ytcp-commentbox class="suelta"><textarea placeholder="Añade un comentario..."></textarea></ytcp-commentbox>';

  const menu = doc.createElement("ytcp-comment-action-menu");
  menu.innerHTML = '<tp-yt-paper-dialog id="action-menu-dialog" role="dialog" data-invisible="1"></tp-yt-paper-dialog>';
  doc.body.appendChild(menu);
  const dlg = menu.querySelector("#action-menu-dialog");
  const cerrar = () => { dlg.setAttribute("data-invisible", "1"); dlg.innerHTML = ""; };
  doc.addEventListener("keydown", (e) => { if (e.key === "Escape") cerrar(); });

  const comentario = (c, esRespuesta) => {
    const el = doc.createElement("ytcp-comment");
    el.setAttribute("comment-id", c.id);
    if (esRespuesta) el.setAttribute("is-reply", ""); else el.id = "comment";
    el.innerHTML = `<div id="content"><div id="metadata"><a id="name">${c.autor}</a><span>•</span><span>${c.hace || "hace 1 hora"}</span></div>
      <yt-formatted-string id="content-text">${c.texto}</yt-formatted-string>
      <div id="comment-actions"><ytcp-comment-action-buttons><div id="toolbar">
        ${c.sinResponder ? "" : '<ytcp-comment-button id="reply-button"><span><ytcp-button class="abrir"><button>Responder</button></ytcp-button></span></ytcp-comment-button>'}
        <ytcp-comment-button id="like-button"><ytcp-icon-button aria-label="Me gusta"></ytcp-icon-button></ytcp-comment-button></div></ytcp-comment-action-buttons></div></div>
      <ytcp-icon-button id="action-menu-button" aria-label="Menú de acciones"></ytcp-icon-button>
      <div id="reply-dialog-container"></div>`;
    el.querySelector("#like-button ytcp-icon-button").addEventListener("click", () => { el.dataset.liked = "1"; });
    el.querySelector("#action-menu-button").addEventListener("click", () => {
      const autor = el.querySelector("#name").textContent;
      const items = ["Buscar comentarios similares", "Quitar", "Denunciar", "Añadir como usuario aprobado", ocultos.has(autor) ? "Mostrar usuario en el canal" : "Ocultar del canal"];
      dlg.innerHTML = items.map((t) => `<tp-yt-paper-item>${t}</tp-yt-paper-item>`).join("");
      dlg.removeAttribute("data-invisible");
      dlg.querySelectorAll("tp-yt-paper-item").forEach((it) => it.addEventListener("click", () => {
        const t = it.textContent;
        cerrar();
        if (t === "Quitar") doc.__quitado = true;
        if (t === "Ocultar del canal") { doc.__ocultados.push(autor); if (!ocultarNoHace) ocultos.add(autor); }
      }));
    });
    el.querySelector(".abrir")?.addEventListener("click", () => setTimeout(() => {
      const cont = el.querySelector("#reply-dialog-container");
      if (cont.children.length) return;
      cont.innerHTML = '<ytcp-comment-reply-dialog><ytcp-commentbox><textarea id="textarea"></textarea></ytcp-commentbox><ytcp-button class="cancelar"><button>Cancelar</button></ytcp-button><ytcp-button class="enviar" disabled><button>Responder</button></ytcp-button></ytcp-comment-reply-dialog>';
      const ta = cont.querySelector("textarea"), env = cont.querySelector(".enviar");
      ta.addEventListener("input", () => { if (ta.value.trim()) env.removeAttribute("disabled"); else env.setAttribute("disabled", ""); });
      cont.querySelector(".cancelar button").addEventListener("click", () => { cont.innerHTML = ""; });
      env.querySelector("button").addEventListener("click", () => {
        if (env.hasAttribute("disabled")) return;
        const texto = ta.value, en = el.getAttribute("comment-id"), autor = el.querySelector("#name").textContent;
        setTimeout(() => {
          doc.__publicadas.push({ en, autor, texto });
          cont.innerHTML = "";
          el.closest("ytcp-comment-thread").querySelector("#replies").appendChild(comentario({ id: `${en.split(".")[0]}.sergi${doc.__publicadas.length}`, autor: "@Sergi_Andrés", texto, hace: "hace 0 segundos" }, true));
        }, lento);
      });
      if (alAbrirCaja) alAbrirCaja(doc, el);
    }, openDelay));
    return el;
  };
  // Pone OTRO comentario en la misma caja, como hace Studio al reciclar la lista.
  doc.__reciclar = (el, c) => {
    el.setAttribute("comment-id", c.id);
    el.querySelector("#name").textContent = c.autor;
    el.querySelector("#content-text").textContent = c.texto;
  };
  hilos.forEach((h, i) => {
    const t = doc.createElement("ytcp-comment-thread");
    t.appendChild(comentario(h, false));
    const r = doc.createElement("ytcp-comment-replies"); r.id = "replies";
    (h.respuestas || []).forEach((x) => r.appendChild(comentario(x, true)));
    t.appendChild(r);
    t.insertAdjacentHTML("beforeend", `<a href="https://studio.youtube.com/video/VID${i}0000000/comments">ver</a><img src="https://i.ytimg.com/vi/VID${i}0000000/hq.jpg" />`);
    app.appendChild(t);
  });
  return { dom, window, doc };
}

async function run(name, opts, assertions) {
  const { window, doc } = opts.real ? buildStudioReal(opts.real) : buildStudio(opts.studio || {});
  if (opts.confirmarMs) window.__YRA2_CONFIRMAR_MS__ = opts.confirmarMs;
  const mock = installChromeMock(window, opts.mock || { reply: "Respuesta de prueba." });
  const code = fs.readFileSync("../content.js", "utf8");
  window.eval(code);

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const ctx = { window, doc, wait, mock, $: (s) => doc.querySelector(s), $$: (s) => [...doc.querySelectorAll(s)] };

  try {
    await assertions(ctx);
    console.log(`  PASA  ${name}`);
    return true;
  } catch (e) {
    console.log(`  FALLA ${name}\n        ${e.message}`);
    return false;
  } finally {
    window.close();
  }
}

module.exports = { run, buildStudio, buildStudioReal, installChromeMock };
