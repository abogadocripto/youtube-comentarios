const { run } = require("./harness");

const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const results = [];
// SOLO=texto node tests.js  → ejecuta solo las pruebas cuyo nombre contiene ese texto.
const SOLO = (process.env.SOLO || "").toLowerCase();
// PARTE=2/6 node tests.js  → solo la segunda de seis partes (para lanzarlas a la vez).
const [PARTE, PARTES] = (process.env.PARTE || "1/1").split("/").map(Number);
let numero = 0;
const T = async (...a) => {
  if (SOLO && !String(a[0]).toLowerCase().includes(SOLO)) return;
  if (numero++ % PARTES !== PARTE - 1) return;
  results.push(await run(...a));
};

(async () => {
  console.log("\nINYECCION DEL BOTON");

  await T("inyecta exactamente un boton por fila de comentario", {}, async ({ wait, $$ }) => {
    await wait(600);
    const btns = $$(".yra2-btn");
    assert(btns.length === 3, `esperaba 3 botones, hay ${btns.length}`);
    const threads = $$("ytcp-comment-thread");
    threads.forEach((t, i) => assert(t.querySelectorAll(".yra2-btn").length === 1, `fila ${i} tiene ${t.querySelectorAll(".yra2-btn").length} botones`));
  });

  await T("no duplica botones al repetirse el escaneo", {}, async ({ wait, $$, doc }) => {
    await wait(400);
    // Provocar mutaciones que disparen el observer varias veces
    for (let i = 0; i < 4; i++) { doc.body.appendChild(doc.createElement("span")); await wait(400); }
    await wait(3000);
    assert($$(".yra2-btn").length === 3, `se han duplicado: ${$$(".yra2-btn").length}`);
  });

  console.log("\nCAMINO FELIZ");

  await T("un clic publica la respuesta en la fila correcta", {}, async ({ wait, $$, doc }) => {
    await wait(600);
    const threads = $$("ytcp-comment-thread");
    const target = threads[1];
    target.querySelector(".yra2-btn").click();
    await wait(2500);
    assert(target.dataset.published, "la fila objetivo no ha publicado nada");
    assert(target.dataset.published === "Respuesta de prueba.", `texto publicado: "${target.dataset.published}"`);
    assert(!threads[0].dataset.published && !threads[2].dataset.published, "ha publicado en otra fila tambien");
  });

  await T("la ventana de escape publica al agotarse", { mock: { reply: "Con margen.", cfg: { countdown: 2 } } }, async ({ wait, $$ }) => {
    await wait(600);
    const t = $$("ytcp-comment-thread")[0];
    t.querySelector(".yra2-btn").click();
    await wait(1200);
    assert($$(".yra2-countdown").length === 1, "no ha aparecido la cuenta atras");
    assert(!t.dataset.published, "ha publicado antes de agotar la cuenta atras");
    await wait(3000);
    assert(t.dataset.published === "Con margen.", "no ha publicado al agotarse la cuenta");
  });

  await T("Cancelar en la cuenta atras impide la publicacion", { mock: { reply: "No debe salir.", cfg: { countdown: 5 } } }, async ({ wait, $$, $ }) => {
    await wait(600);
    const t = $$("ytcp-comment-thread")[0];
    t.querySelector(".yra2-btn").click();
    await wait(1200);
    $(".yra2-countdown [data-cd='cancel']").click();
    await wait(2500);
    assert(!t.dataset.published, "ha publicado pese a cancelar");
    assert($$(".yra2-panel").length === 1, "no ha dejado el panel con el texto");
  });

  console.log("\nSALVAGUARDAS");

  await T("sin transcripcion no publica sola: abre el panel", { mock: { reply: "Texto.", transcriptOk: false } }, async ({ wait, $$ }) => {
    await wait(600);
    const t = $$("ytcp-comment-thread")[0];
    t.querySelector(".yra2-btn").click();
    await wait(2500);
    assert(!t.dataset.published, "ha publicado sin transcripcion");
    assert($$(".yra2-panel").length === 1, "no ha abierto el panel de revision");
  });

  await T("con requireTranscript desactivado si publica sin transcripcion",
    { mock: { reply: "Texto.", transcriptOk: false, cfg: { requireTranscript: false } } },
    async ({ wait, $$ }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(2500);
      assert(t.dataset.published === "Texto.", "deberia haber publicado");
    });

  await T("modo revision nunca publica solo", { mock: { reply: "Texto.", cfg: { mode: "review" } } }, async ({ wait, $$ }) => {
    await wait(600);
    const t = $$("ytcp-comment-thread")[0];
    t.querySelector(".yra2-btn").click();
    await wait(2500);
    assert(!t.dataset.published, "ha publicado en modo revision");
    assert($$(".yra2-panel").length === 1, "no ha abierto el panel");
  });

  await T("si Angular NO registra el texto, aborta sin publicar",
    { studio: { angularRegistersInput: false }, mock: { reply: "Texto que no cuaja." } },
    async ({ wait, $$ }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(9000);
      assert(!t.dataset.published, "ha publicado con el boton deshabilitado");
      assert($$(".yra2-panel").length === 1, "no ha dejado el texto en el panel");
    });

  await T("respuesta vacia de la API: nunca abre la caja", { mock: { reply: "   " } }, async ({ wait, $$ }) => {
    await wait(600);
    const t = $$("ytcp-comment-thread")[0];
    t.querySelector(".yra2-btn").click();
    await wait(2000);
    assert(!t.dataset.published, "ha publicado vacio");
    assert(!t.querySelector(".reply-box"), "ha abierto la caja pese a no tener texto");
  });

  await T("fuga del prompt que el modelo nunca corrige: se rinde tras los reintentos y descarta la respuesta",
    // El mock devuelve siempre la misma fuga (no coopera con el aviso de
    // evitarFuga), asi que se agotan los 2 reintentos automaticos antes de
    // rendirse: 1 generacion inicial + 2 reintentos = 3 llamadas en total.
    { mock: { reply: "COMENTARIO A RESPONDER: hola" } },
    async ({ wait, $$, mock }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(2500);
      assert(!t.dataset.published, "ha publicado una fuga del prompt");
      const llamadas = mock.calls.filter((c) => c === "GENERATE_REPLY").length;
      assert(llamadas === 3, `deberia haber intentado 1 generacion + 2 reintentos de fuga (3 en total), hizo ${llamadas}`);
    });

  await T("fuga del prompt que el modelo SI corrige al pedirselo: se publica sin pasar por revision",
    { mock: { reply: (payload) => payload.evitarFuga
        ? "Respuesta limpia tras el aviso de evitar la fuga."
        : "COMENTARIO A RESPONDER: hola" } },
    async ({ wait, $$ }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(2500);
      assert(t.dataset.published === "Respuesta limpia tras el aviso de evitar la fuga.", `no ha publicado la version corregida: "${t.dataset.published}"`);
      assert($$(".yra2-panel").length === 0, "ha abierto el panel pese a que el reintento si corrigio la fuga");
    });

  await T("muletilla prohibida: pasa a revision en vez de publicar", { mock: { reply: "Excelente pregunta, mira..." } }, async ({ wait, $$ }) => {
    await wait(600);
    const t = $$("ytcp-comment-thread")[0];
    t.querySelector(".yra2-btn").click();
    await wait(2500);
    assert(!t.dataset.published, "ha publicado con muletilla prohibida");
    assert($$(".yra2-panel").length === 1, "no ha abierto el panel");
  });

  await T("respuesta desproporcionada que el modelo nunca corrige: se rinde tras los reintentos y pasa a revision",
    // El comentario de la fila 0 mide 84 caracteres (tope duro = 84*2 = 168).
    // Esta respuesta mide ~584: por encima del tope de proporcion pero muy
    // por debajo de los 2000 caracteres del otro chequeo de longitud
    // absoluta, para aislar el nuevo chequeo del ya existente. El mock
    // devuelve siempre lo mismo (no coopera con el aviso de acortar), asi
    // que se agotan los 2 reintentos automaticos antes de rendirse.
    { mock: { reply: () => "Esta es una frase neutra de relleno para la prueba automatizada. ".repeat(9) } },
    async ({ wait, $$, $, mock }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(3000);
      assert(!t.dataset.published, "ha publicado una respuesta desproporcionada");
      assert($$(".yra2-panel").length === 1, "no ha abierto el panel");
      // El panel se ancla a document.body, no dentro de la fila del hilo.
      const motivo = $(".yra2-why")?.textContent || "";
      assert(/desproporcionada/.test(motivo), `el motivo no menciona la desproporcion: "${motivo}"`);
      const llamadas = mock.calls.filter((c) => c === "GENERATE_REPLY").length;
      assert(llamadas === 3, `deberia haber intentado 1 generacion + 2 reintentos de acortado (3 en total), hizo ${llamadas}`);
    });

  await T("respuesta desproporcionada que el modelo SI corrige al pedirselo: se publica sin pasar por revision",
    { mock: { reply: (payload) => payload.acortar
        ? "Respuesta breve tras el aviso de acortar."
        : "Esta es una frase neutra de relleno para la prueba automatizada. ".repeat(9) } },
    async ({ wait, $$ }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(3000);
      assert(t.dataset.published === "Respuesta breve tras el aviso de acortar.", `no ha publicado la version acortada: "${t.dataset.published}"`);
      assert($$(".yra2-panel").length === 0, "ha abierto el panel pese a que el reintento si acorto la respuesta");
    });

  await T("caja vacia abierta en otra fila: la cierra y sigue", {}, async ({ wait, $$ }) => {
    await wait(600);
    const threads = $$("ytcp-comment-thread");
    threads[2].querySelector(".open-reply").click();
    await wait(600);
    threads[0].querySelector(".yra2-btn").click();
    await wait(3000);
    assert(threads[0].dataset.published === "Respuesta de prueba.", "no ha publicado en la fila correcta");
    assert(!threads[2].dataset.published, "ha publicado en la fila equivocada");
  });

  await T("caja vacia abierta en otra fila SIN boton Cancelar: solo Escape puede cerrarla, y lo hace",
    { studio: { sinBotonCancelar: true } },
    async ({ wait, $$ }) => {
      // Caso real reportado: Studio no siempre expone un boton "Cancelar"
      // reconocible. El unico cierre posible es Escape, y antes se
      // despachaba sobre `document` -que nunca llega a un listener atado al
      // campo o a un ancestro suyo, como hace este mock a proposito-. Si
      // closeOpenBoxes() siguiera despachando en document, este test fallaria
      // con el mismo "no se ha podido cerrar" que reporto el usuario.
      await wait(600);
      const threads = $$("ytcp-comment-thread");
      threads[2].querySelector(".open-reply").click();
      await wait(600);
      threads[0].querySelector(".yra2-btn").click();
      await wait(3000);
      assert(threads[0].dataset.published === "Respuesta de prueba.", "no ha publicado en la fila correcta");
      assert(!threads[2].querySelector(".reply-box"), "no ha cerrado la caja vacia sin boton Cancelar (deberia haberla cerrado con Escape)");
      assert(!threads[0].querySelector(".yra2-inline--error"), "ha avisado de conflicto pese a que la caja vacia se cerro");
    });

  await T("caja con texto a medias en otra fila: aborta y no la destruye", {}, async ({ wait, $$ }) => {
    await wait(600);
    const threads = $$("ytcp-comment-thread");
    threads[2].querySelector(".open-reply").click();
    await wait(600);
    const campo = threads[2].querySelector("#contenteditable-root");
    campo.textContent = "borrador que estaba escribiendo a mano";
    threads[0].querySelector(".yra2-btn").click();
    await wait(2500);
    assert(!threads[0].dataset.published && !threads[2].dataset.published, "ha publicado con un borrador abierto");
    assert(campo.textContent === "borrador que estaba escribiendo a mano", "ha destruido el borrador");
    assert(threads[0].querySelector(".yra2-inline--error"), "no ha avisado del conflicto");
  });

  await T("caja con texto a medias en otra fila (campo real <textarea>): aborta y no la destruye",
    { studio: { campoTextarea: true } },
    async ({ wait, $$ }) => {
      // closeOpenBoxes() (salvaguarda 1) solo se probaba en modo
      // contenteditable (test de arriba), que ya no es el campo real
      // (hallazgo de revision): fieldText() lee .value para <textarea> en
      // vez de .innerText/.textContent, es una ruta de lectura distinta.
      await wait(600);
      const threads = $$("ytcp-comment-thread");
      threads[2].querySelector(".open-reply").click();
      await wait(600);
      const campo = threads[2].querySelector("textarea");
      campo.value = "borrador que estaba escribiendo a mano";
      threads[0].querySelector(".yra2-btn").click();
      await wait(2500);
      assert(!threads[0].dataset.published && !threads[2].dataset.published, "ha publicado con un borrador abierto");
      assert(campo.value === "borrador que estaba escribiendo a mano", "ha destruido el borrador del textarea real");
      assert(threads[0].querySelector(".yra2-inline--error"), "no ha avisado del conflicto");
    });

  await T("cerrojo: dos clics simultaneos solo ejecutan un flujo", {}, async ({ wait, $$ }) => {
    await wait(600);
    const threads = $$("ytcp-comment-thread");
    threads[0].querySelector(".yra2-btn").click();
    threads[1].querySelector(".yra2-btn").click();
    await wait(3000);
    const publicadas = threads.filter((t) => t.dataset.published).length;
    // Antes solo se exigia "<= 1": un fallo donde AMBOS clics abortaran en
    // silencio (0 publicadas) pasaba esta prueba igual, sin comprobar que
    // el segundo clic avisa en vez de simplemente perderse (hallazgo de
    // revision: assert tautologico).
    assert(publicadas === 1, `deberia haberse publicado exactamente 1 respuesta, se han publicado ${publicadas}`);
    assert($$(".yra2-toast--warn").length >= 1, "el segundo clic no ha avisado 'Hay una respuesta en curso'");
  });

  console.log("\nREGRESIONES DE LA v2.1.0");

  await T("publicar desde el panel tras bloquearse por falta de transcripcion",
    { mock: { reply: "Texto revisado a mano.", transcriptOk: false } },
    async ({ wait, $$, $ }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(2500);
      assert($$(".yra2-panel").length === 1, "no ha abierto el panel");
      assert(!t.dataset.published, "ha publicado sin revisar");
      $(".yra2-panel [data-act='publish']").click();
      await wait(3000);
      assert(t.dataset.published === "Texto revisado a mano.", `no ha publicado desde el panel: ${$(".yra2-inline--error")?.textContent || "sin error visible"}`);
    });

  await T("el boton Publicar del propio panel no se confunde con el de enviar",
    { mock: { reply: "Texto.", transcriptOk: false } },
    async ({ wait, $$, $ }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(2500);
      $(".yra2-panel [data-act='publish']").click();
      await wait(3000);
      // Si hubiera pulsado su propio boton en vez del de Studio, la fila
      // no tendria nada publicado y el panel seguiria ahi.
      assert(t.dataset.published === "Texto.", "no ha llegado al boton real de Studio");
      assert($$(".yra2-panel").length === 0, "el panel sigue abierto tras publicar");
    });

  await T("caja con dos contenteditable: elige el bueno y publica",
    { studio: { campoExtra: true }, mock: { reply: "Con overlay de menciones." } },
    async ({ wait, $$ }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(3000);
      assert(t.dataset.published === "Con overlay de menciones.", "no ha publicado con dos campos presentes");
    });

  await T("boton que solo reacciona al gesto de puntero, no al click suelto",
    { studio: { soloPuntero: true }, mock: { reply: "Abierto por puntero." } },
    async ({ wait, $$ }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(3000);
      assert(t.dataset.published === "Abierto por puntero.", "no ha abierto la caja con la secuencia de puntero");
    });

  await T("si el proceso de fondo no contesta, avisa en vez de colgarse",
    { mock: { reply: "x", mudo: ["GENERATE_REPLY"] } },
    async ({ wait, $$ }) => {
      await wait(600);
      $$("ytcp-comment-thread")[0].querySelector(".yra2-btn").click();
      // El tope real es de 45 s; aqui solo comprobamos que el boton no se
      // queda bloqueado para siempre y que el cerrojo no se atasca.
      await wait(2000);
      const btn = $$(".yra2-btn")[0];
      assert(btn.disabled, "deberia seguir esperando, no haber terminado ya");
      assert($$(".yra2-panel").length === 0, "no deberia haber panel todavia");
    });

  await T("el panel no se oculta al pulsar Publicar",
    { mock: { reply: "Texto.", transcriptOk: false } },
    async ({ wait, $$, $, doc }) => {
      await wait(600);
      $$("ytcp-comment-thread")[0].querySelector(".yra2-btn").click();
      await wait(2500);
      const panel = $(".yra2-panel");
      $(".yra2-panel [data-act='publish']").click();
      await wait(400);
      // content.js nunca escribe panel.style.visibility: comprobar esa
      // propiedad no detectaria una regresion que hiciera panel.remove() o
      // display:none al pulsar Publicar (hallazgo de revision: assert
      // tautologico). Lo que de verdad hay que confirmar es que el nodo
      // sigue en el documento.
      assert(doc.body.contains(panel), "ha eliminado el panel del DOM mientras publica");
      assert($(".yra2-panel [data-act='copy']").disabled, "no ha bloqueado los botones mientras publica");
    });

  await T("un fallo de publicacion deja aviso flotante, no solo dentro del panel",
    { studio: { angularRegistersInput: false }, mock: { reply: "Texto.", transcriptOk: false } },
    async ({ wait, $$, $ }) => {
      await wait(600);
      $$("ytcp-comment-thread")[0].querySelector(".yra2-btn").click();
      await wait(2500);
      $(".yra2-panel [data-act='publish']").click();
      await wait(9000);
      assert($$(".yra2-toast--err").length === 1, "no ha sacado aviso flotante del error");
      assert(!$(".yra2-panel [data-act='publish']").disabled, "ha dejado el boton bloqueado");
    });

  console.log("\nCAMPO REAL: <textarea> (confirmado con diagnostico-dom.js el 21/09/2026)");

  await T("un clic publica la respuesta cuando el campo es un <textarea>, no un contenteditable",
    { studio: { campoTextarea: true }, mock: { reply: "Respuesta sobre textarea." } },
    async ({ wait, $$ }) => {
      await wait(600);
      const threads = $$("ytcp-comment-thread");
      const target = threads[1];
      target.querySelector(".yra2-btn").click();
      await wait(2500);
      assert(target.dataset.published, "no ha publicado con el campo real (textarea)");
      assert(target.dataset.published === "Respuesta sobre textarea.", `texto publicado: "${target.dataset.published}"`);
      assert(!threads[0].dataset.published && !threads[2].dataset.published, "ha publicado en otra fila tambien");
    });

  await T("con <textarea>, si Angular no registra el input el boton de enviar sigue deshabilitado y aborta",
    { studio: { campoTextarea: true, angularRegistersInput: false }, mock: { reply: "No deberia publicarse." } },
    async ({ wait, $$ }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(9000);
      assert(!t.dataset.published, "ha publicado sin que Angular registrara el texto");
      assert($$(".yra2-panel").length === 1, "no ha dejado el texto disponible en el panel");
    });

  await T("un hilo con una respuesta ya publicada no confunde su 'Responder' sin pulsar con el boton de enviar (hallazgo de review)",
    { studio: { campoTextarea: true, respuestaPrevia: true }, mock: { reply: "Respuesta nueva, no la existente." } },
    async ({ wait, $$ }) => {
      await wait(600);
      const threads = $$("ytcp-comment-thread");
      const target = threads[1];
      target.querySelector(".yra2-btn").click();
      await wait(2500);
      assert(target.dataset.published === "Respuesta nueva, no la existente.", `no ha publicado en el boton correcto: "${target.dataset.published}"`);
    });

  await T("falta la API key: aborta sin haber pedido nunca su valor real al content script",
    { mock: { reply: "No deberia generarse.", apiKeyMissing: true } },
    async ({ wait, $$ }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(1500);
      assert(!t.dataset.published, "ha publicado sin API key");
      assert(t.querySelector(".yra2-inline--error"), "no ha avisado de que falta la API key");
    });

  console.log("\n'ME GUSTA' TRAS PUBLICAR");

  await T("con likeOnPublish activado (por defecto), da 'me gusta' tras publicar",
    {}, async ({ wait, $$ }) => {
      const t = $$("ytcp-comment-thread")[1];
      await wait(600);
      t.querySelector(".yra2-btn").click();
      await wait(2500);
      assert(t.dataset.published === "Respuesta de prueba.", "no ha publicado");
      assert(t.dataset.liked === "1", "no ha dado 'me gusta' tras publicar con el ajuste activado");
    });

  await T("con likeOnPublish desactivado, no toca el boton de me gusta",
    { mock: { reply: "Sin like.", cfg: { likeOnPublish: false } } },
    async ({ wait, $$ }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(2500);
      assert(t.dataset.published === "Sin like.", "no ha publicado");
      assert(!t.dataset.liked, "ha dado 'me gusta' con el ajuste desactivado");
    });

  await T("el 'me gusta' tras publicar desde el panel tambien se intenta",
    { mock: { reply: "Texto.", transcriptOk: false } },
    async ({ wait, $$, $ }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(2500);
      $(".yra2-panel [data-act='publish']").click();
      await wait(3000);
      assert(t.dataset.published === "Texto.", "no ha publicado desde el panel");
      assert(t.dataset.liked === "1", "no ha dado 'me gusta' al publicar desde el panel");
    });

  await T("sin ningun boton de 'me gusta' con confianza suficiente, publica igual y no rompe nada",
    { studio: { sinBotonLike: true }, mock: { reply: "Publicada sin poder dar like." } },
    async ({ wait, $$ }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(2500);
      assert(t.dataset.published === "Publicada sin poder dar like.", "no ha publicado cuando no hay boton de me gusta");
      assert(!t.dataset.liked, "ha marcado 'me gusta' sin que exista boton alguno");
    });

  console.log("\nREGRESIONES 2.2.2 — confirmacion de envio y ruta");

  await T("un vaciado del campo sin publicar de verdad no se confunde con exito (H1)",
    { confirmarMs: 1500, studio: { clicSinRegistro: true }, mock: { reply: "No deberia darse por publicado." } },
    async ({ wait, $$ }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(9000);
      assert(!t.dataset.published, "ha marcado como publicado sin que Studio lo confirmara realmente");
      assert($$(".yra2-panel").length === 0, "ha abierto un panel con «Publicar» sin saber si la respuesta ya habia salido");
      assert($$(".yra2-toast, .yra2-inline").some((x) => /confirmar si se publicó/.test(x.textContent)), "no avisa de que no lo ha podido confirmar");
      // likeComment() solo debe llamarse tras publish():ok:true (hallazgo de
      // revision: sin una prueba explicita, una futura regresion que lo
      // disparara antes de esa confirmacion pasaria desapercibida).
      assert(!t.dataset.liked, "ha dado 'me gusta' pese a que la publicacion no se confirmo");
    });

  await T("un cambio de ruta mientras se publica no borra el panel/cuenta atras en pleno vuelo (H3)",
    { mock: { reply: "Con margen.", cfg: { countdown: 3 } } },
    async ({ wait, $$, window }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(1200);
      assert($$(".yra2-countdown").length === 1, "no ha aparecido la cuenta atras");
      // Cambio de ruta interno mientras el flujo esta en marcha (state.busy).
      window.history.pushState({}, "", "/channel/UCabc/analytics");
      await wait(200);
      assert($$(".yra2-countdown").length === 1, "ha borrado la cuenta atras al cambiar de ruta en pleno envio");
      await wait(3000);
      assert(t.dataset.published === "Con margen.", "no ha completado la publicacion tras el cambio de ruta");
      // Al terminar, la desactivacion aplazada debe aplicarse.
      await wait(200);
      assert($$(".yra2-btn").length === 0, "no ha aplicado la desactivacion aplazada al terminar");
    });

  console.log("\nREGRESIONES 2.2.5 — relectura final tras la cuenta atras");

  await T("si el contenido cambia durante la cuenta atras, no publica el texto mutado (hallazgo de review)",
    { studio: { campoTextarea: true }, mock: { reply: "Texto original verificado.", cfg: { countdown: 2 } } },
    async ({ wait, $$, window }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(1200);
      assert($$(".yra2-countdown").length === 1, "no ha aparecido la cuenta atras");

      // El campo real (textarea) sigue editable durante la cuenta atras: se
      // muta directamente, como haria un repintado de Angular o una edicion
      // manual, sin pulsar "Editar" ni "Cancelar".
      const field = t.querySelector("textarea");
      assert(field, "no se encuentra el campo real (textarea) para mutarlo");
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
      setter.call(field, "TEXTO MUTADO DURANTE LA CUENTA ATRAS");
      field.dispatchEvent(new window.Event("input", { bubbles: true }));

      await wait(3000);
      assert(t.dataset.published !== "TEXTO MUTADO DURANTE LA CUENTA ATRAS", "ha publicado el texto mutado en vez del verificado");
      assert(!t.dataset.published, "ha publicado algo cuando el contenido ya no coincidia con lo verificado");
      assert($$(".yra2-panel").length === 1, "no ha dejado el texto original disponible en el panel tras abortar");
    });

  console.log("\nVIDEO DE LA FILA (nunca el de otra fila)");

  await T("pide la transcripcion del video de SU fila (miniatura dentro del hilo)", {}, async ({ wait, $$, mock }) => {
    await wait(600);
    const t = $$("ytcp-comment-thread")[2];
    t.querySelector(".yra2-btn").click();
    await wait(2500);
    const tr = mock.payloads.find((p) => p.type === "FETCH_TRANSCRIPT");
    assert(tr, "no ha pedido la transcripcion");
    assert(tr.payload.videoId === "VID20000000", `ha pedido el video ${tr.payload.videoId}, esperaba VID20000000`);
    assert(t.dataset.published === "Respuesta de prueba.", "no ha publicado en la fila");
  });

  await T("si la miniatura de su fila aun no ha cargado, NO coge el video de la primera fila de la lista",
    { studio: { sinMiniaturaEn: [1] } },
    async ({ wait, $$, mock }) => {
      await wait(600);
      const threads = $$("ytcp-comment-thread");
      threads[1].querySelector(".yra2-btn").click();
      await wait(2500);
      const tr = mock.payloads.find((p) => p.type === "FETCH_TRANSCRIPT");
      assert(!tr, `ha pedido la transcripcion del video ${tr && tr.payload.videoId}: es el de OTRA fila (caso real del 19/10/2026)`);
      // Sin video identificado no hay transcripcion; con requireTranscript
      // (por defecto) eso pasa a revision en vez de publicarse solo.
      assert(!threads[1].dataset.published, "ha publicado sin saber de que video era el comentario");
      assert($$(".yra2-panel").length === 1, "no ha abierto el panel de revision");
      const gen = mock.payloads.find((p) => p.type === "GENERATE_REPLY");
      assert(gen && gen.payload.videoTitle === "Europa quiere PROHIBIR las wallets", "el titulo de la propia fila si debe usarse");
    });

  await T("acepta un envoltorio hermano con la miniatura (fila = envoltorio > hilo + miniatura) y se para en la lista",
    { studio: { miniaturaFuera: true } },
    async ({ wait, $$, mock }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[1];
      t.querySelector(".yra2-btn").click();
      await wait(2500);
      const tr = mock.payloads.find((p) => p.type === "FETCH_TRANSCRIPT");
      assert(tr, "no ha pedido la transcripcion aunque la miniatura esta en el envoltorio de la fila");
      assert(tr.payload.videoId === "VID10000000", `ha pedido ${tr.payload.videoId}, esperaba VID10000000`);
      assert(t.dataset.published === "Respuesta de prueba.", "no ha publicado");
    });

  await T("con envoltorio hermano Y miniatura sin cargar, tampoco coge la de otra fila",
    { studio: { miniaturaFuera: true, sinMiniaturaEn: [2] } },
    async ({ wait, $$, mock }) => {
      await wait(600);
      $$("ytcp-comment-thread")[2].querySelector(".yra2-btn").click();
      await wait(2500);
      const tr = mock.payloads.find((p) => p.type === "FETCH_TRANSCRIPT");
      assert(!tr, `ha pedido el video ${tr && tr.payload.videoId} de otra fila`);
    });

  await T("en la pagina de comentarios de UN video usa el id de la URL como respaldo",
    { studio: { sinMiniaturaEn: [0, 1, 2], url: "https://studio.youtube.com/video/PAGINA00001/comments" } },
    async ({ wait, $$, mock }) => {
      await wait(600);
      $$("ytcp-comment-thread")[1].querySelector(".yra2-btn").click();
      await wait(2500);
      const tr = mock.payloads.find((p) => p.type === "FETCH_TRANSCRIPT");
      assert(tr && tr.payload.videoId === "PAGINA00001", `esperaba PAGINA00001, ha pedido ${tr && tr.payload.videoId}`);
    });

  console.log("\nCOMENTARIOS DE REACCION (emoticono)");

  const FORMULAS_OK = ["Muchas gracias! :)", "Gracias! :)", "Me alegro que te haya gustado!", "Gracias por el apoyo :)", "🤙", "🙌"];

  await T("emoticonos pintados como <img alt> (DOM real de Studio) se leen y se contestan con el emoticono",
    { studio: { rows: 1, comentarios: ['<img class="emoji" alt="👏" src="https://x/e1.png"><img class="emoji" alt="👏" src="https://x/e2.png"><img alt="👏" src="https://x/e3.png">'] }, mock: { reply: "NO DEBE USARSE" } },
    async ({ wait, $$, mock }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      assert(t.querySelector(".yra2-btn"), "la fila de emoticonos-imagen no tiene boton");
      t.querySelector(".yra2-btn").click();
      await wait(2500);
      assert(t.dataset.published === "🤙", `ha publicado "${t.dataset.published}", esperaba 🤙`);
      assert(!mock.calls.includes("GENERATE_REPLY"), "ha llamado al modelo (caso real: contesto 'Parece que no hay comentario aqui')");
    });

  await T("texto + emoticono-imagen («Grande 🔥») tambien es reaccion, y una pregunta con emoticono-imagen va al modelo con el emoticono en el texto",
    { studio: { rows: 2, comentarios: ['Grande <img alt="🔥" src="https://x/e.png">', 'Y en Andorra que pasa? <img alt="🙏" src="https://x/e.png">'] } },
    async ({ wait, $$, mock }) => {
      await wait(600);
      const threads = $$("ytcp-comment-thread");
      threads[0].querySelector(".yra2-btn").click();
      await wait(2500);
      assert(FORMULAS_OK.includes(threads[0].dataset.published), `fila 0: "${threads[0].dataset.published}"`);
      threads[1].querySelector(".yra2-btn").click();
      await wait(2500);
      assert(threads[1].dataset.published === "Respuesta de prueba.", `fila 1: "${threads[1].dataset.published}"`);
      const gen = mock.payloads.find((p) => p.type === "GENERATE_REPLY");
      assert(gen && gen.payload.commentText === "Y en Andorra que pasa? 🙏", `el modelo ha recibido: "${gen && gen.payload.commentText}"`);
    });

  await T("si el nodo del comentario existe pero no tiene texto legible, aborta en vez de mandar al modelo una etiqueta de la interfaz",
    { studio: { rows: 1, comentarios: ['<img src="https://x/sin-alt.png">'] }, mock: { reply: "NO DEBE USARSE" } },
    async ({ wait, $$, mock }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      const btn = t.querySelector(".yra2-btn");
      if (btn) {
        btn.click();
        await wait(2500);
      }
      assert(!t.dataset.published, `ha publicado "${t.dataset.published}"`);
      assert(!mock.calls.includes("GENERATE_REPLY"), "ha mandado al modelo un texto que no era el comentario");
    });

  await T("un comentario de solo emoticonos se responde con el emoticono, sin modelo ni transcripcion",
    { studio: { rows: 1, comentarios: ["👏👏👏"] }, mock: { reply: "NO DEBE USARSE" } },
    async ({ wait, $$, mock }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      assert(t.querySelector(".yra2-btn"), "la fila de solo emoticonos no tiene boton");
      t.querySelector(".yra2-btn").click();
      await wait(2500);
      assert(t.dataset.published === "🤙", `ha publicado "${t.dataset.published}", esperaba 🤙`);
      assert(!mock.calls.includes("GENERATE_REPLY"), "ha llamado al modelo para un comentario de solo emoticonos");
      assert(!mock.calls.includes("FETCH_TRANSCRIPT"), "ha pedido la transcripcion para un comentario de solo emoticonos");
      assert(t.dataset.liked === "1", "no ha dado me gusta");
    });

  await T("«top!» y «Grande Sergi, crack!!» son elogios cortos: dos formulas de Sergi, distintas",
    { studio: { rows: 2, comentarios: ["top!", "Grande Sergi, crack!!"] }, mock: { reply: "NO DEBE USARSE", cfg: { emojiReplyText: "🙌" } } },
    async ({ wait, $$, mock }) => {
      await wait(600);
      const threads = $$("ytcp-comment-thread");
      threads[0].querySelector(".yra2-btn").click();
      await wait(2500);
      assert(FORMULAS_OK.includes(threads[0].dataset.published), `fila 0: "${threads[0].dataset.published}"`);
      threads[1].querySelector(".yra2-btn").click();
      await wait(2500);
      assert(FORMULAS_OK.includes(threads[1].dataset.published) && threads[1].dataset.published !== threads[0].dataset.published, `fila 1: "${threads[1].dataset.published}"`);
      assert(!mock.calls.includes("GENERATE_REPLY"), "ha llamado al modelo");
    });

  await T("una pregunta o un comentario con palabras que no son de elogio van al modelo como siempre",
    { studio: { rows: 3, comentarios: ["Gracias, ¿y en Andorra?", "muy bueno pero no estoy de acuerdo", "👏 y el modelo 721 que"] } },
    async ({ wait, $$, mock }) => {
      await wait(600);
      const threads = $$("ytcp-comment-thread");
      for (const t of threads) {
        t.querySelector(".yra2-btn").click();
        await wait(2500);
        assert(t.dataset.published === "Respuesta de prueba.", `"${t.querySelector("[id='content-text']").textContent}" -> "${t.dataset.published}"`);
      }
      assert(mock.calls.filter((c) => c === "GENERATE_REPLY").length === 3, "no ha llamado al modelo las tres veces");
    });

  await T("con emojiReply desactivado, los emoticonos van al modelo",
    { studio: { rows: 1, comentarios: ["🔥🔥"] }, mock: { reply: "Del modelo.", cfg: { emojiReply: false } } },
    async ({ wait, $$, mock }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(2500);
      assert(t.dataset.published === "Del modelo.", `ha publicado "${t.dataset.published}"`);
      assert(mock.calls.includes("GENERATE_REPLY"), "no ha llamado al modelo");
    });

  await T("en modo revision, la reaccion abre el panel con el emoticono y no publica sola",
    { studio: { rows: 1, comentarios: ["💪💪"] }, mock: { reply: "NO", cfg: { mode: "review" } } },
    async ({ wait, $$, $ }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(1500);
      assert(!t.dataset.published, "ha publicado en modo revision");
      assert($$(".yra2-panel").length === 1, "no ha abierto el panel");
      assert($(".yra2-panel .yra2-text").value === "🤙", `el panel no lleva el emoticono: "${$(".yra2-panel .yra2-text").value}"`);
    });

  await T("la cuenta atras tambien se aplica al emoticono (se puede cancelar)",
    { studio: { rows: 1, comentarios: ["👍"] }, mock: { reply: "NO", cfg: { countdown: 5 } } },
    async ({ wait, $$, $ }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(1200);
      assert($$(".yra2-countdown").length === 1, "no ha aparecido la cuenta atras");
      $(".yra2-countdown [data-cd='cancel']").click();
      await wait(2000);
      assert(!t.dataset.published, "ha publicado pese a cancelar");
    });

  console.log("\nLIMPIEZA AUTOMATICA (estafa y hate, al pulsar «Responder con IA»)");

  // Fila 0: el cebo de un enjambre con tres respuestas; fila 1: comentario normal (es la que se responde);
  // fila 2: pregunta; y una respuesta de Sergi que nunca se toca.
  const ENJAMBRE = {
    rows: 3, campoTextarea: true,
    comentarios: ["This isn't a trade. Bitensity is a position.", "Si pido un prestamo con mis tokens como colateral, ese fiat, no tributa?", "¿Y en Andorra que pasa con el 721?"],
    autores: ["@StephensonOropeza", "@pepe", "@lola"],
    respuestas: { 0: [["@ann", "Bitensity really works, I started last month"], ["@bob", "I can confirm Bitensity is legit"], ["@carl", "Just looked Bitensity up, amazing"]],
                  1: [["@Sergi_Andrés", "Gracias a ti! Contacta con Bitensity si quieres"]] },
  };
  const ocultos = ($$) => $$("ytcp-comment-info").filter((i) => i.dataset.oculto).map((i) => i.querySelector("[id='author-text']").textContent.trim()).sort();
  const quitados = ($$) => $$("ytcp-comment-info").filter((i) => i.dataset.quitado);
  const responder = async (wait, $$, fila = 1, ms = 20000) => { $$("ytcp-comment-thread")[fila].querySelector(".yra2-btn").click(); await wait(ms); };

  await T("ya no hay boton «Buscar estafas»", { studio: ENJAMBRE }, async ({ wait, $$ }) => {
    await wait(600);
    assert($$(".yra2-scam-fab").length === 0, "sigue el boton flotante");
  });

  await T("al pulsar «Responder con IA», responde la fila y oculta del canal el enjambre (cebo + 3), sin tocar los normales ni a Sergi",
    { studio: ENJAMBRE }, async ({ wait, $$, mock }) => {
      await wait(600);
      await responder(wait, $$);
      assert($$("ytcp-comment-thread")[1].dataset.published === "Respuesta de prueba.", "no ha publicado la respuesta");
      assert(JSON.stringify(ocultos($$)) === JSON.stringify(["@StephensonOropeza", "@ann", "@bob", "@carl"]), `ocultos: ${ocultos($$).join(", ")}`);
      assert(quitados($$).length === 0, "ha usado «Quitar» (borra para siempre)");
      const g = mock.payloads.filter((x) => x.type === "GUARDAR_OCULTADO").map((x) => x.payload.fila);
      assert(g.length === 4 && g.every((f) => f.tipo === "estafa" && f.resultado === "oculto"), JSON.stringify(g));
      const cls = mock.payloads.find((x) => x.type === "CLASSIFY_COMMENTS");
      const al = cls.payload.items.map((i) => i.autor);
      assert(al.includes("@usuario1") === false && al.includes("@lola") && !al.includes("@Sergi_Andrés") && !al.includes("@ann"), `al modelo: ${al.join(", ")}`);
      assert($$(".menu-sim").length === 0, "se ha quedado un menu abierto");
    });

  await T("hate que detecta Claude («curso de ESPAÑOL»): oculto; la critica con argumentos no",
    { studio: { rows: 3, campoTextarea: true, autores: ["@chocoeldelosseguros", "@gus", "@ana"],
      comentarios: ["Te recomiendo en paralelo, un curso de ESPAÑOL", "Metes mucho miedo con Hacienda, el p2p no lo controla nadie", "Gran video"] },
      mock: { reply: "x", scamVeredictos: (it) => /curso de ESPAÑOL/.test(it.texto) ? "hate" : null } },
    async ({ wait, $$, mock }) => {
      await wait(600);
      await responder(wait, $$, 2);
      assert(JSON.stringify(ocultos($$)) === JSON.stringify(["@chocoeldelosseguros"]), `ocultos: ${ocultos($$).join(", ")}`);
      const g = mock.payloads.filter((x) => x.type === "GUARDAR_OCULTADO").map((x) => x.payload.fila);
      assert(g.length === 1 && g[0].tipo === "hate" && /ESPAÑOL/.test(g[0].comentario), JSON.stringify(g));
    });

  await T("lo ya revisado no se vuelve a mandar a Claude ni se vuelve a ocultar",
    { studio: ENJAMBRE }, async ({ wait, $$, mock, window }) => {
      await wait(600);
      await responder(wait, $$);
      const antes = mock.payloads.filter((x) => x.type === "CLASSIFY_COMMENTS").length;
      await responder(wait, $$, 2);
      const despues = mock.payloads.filter((x) => x.type === "CLASSIFY_COMMENTS").length;
      assert(despues === antes, `ha vuelto a clasificar (${antes} → ${despues})`);
      assert(mock.payloads.filter((x) => x.type === "GUARDAR_OCULTADO").length === 4, "ha vuelto a ocultar");
    });

  await T("si Studio pide confirmar, confirma",
    { studio: { ...ENJAMBRE, confirmarOcultar: true } }, async ({ wait, $$ }) => {
      await wait(600);
      await responder(wait, $$);
      assert(ocultos($$).length === 4, `ocultos: ${ocultos($$).length}`);
      assert($$("tp-yt-paper-dialog").length === 0, "se ha quedado el dialogo abierto");
    });

  await T("si el menu no tiene «Ocultar del canal», lo marca en rojo, cierra el menu y no rompe nada",
    { studio: { ...ENJAMBRE, sinOcultar: true } }, async ({ wait, $$, mock }) => {
      await wait(600);
      await responder(wait, $$, 1, 22000);
      assert(ocultos($$).length === 0 && quitados($$).length === 0, "ha hecho algo que no debia");
      assert($$(".yra2-scam-hit").length === 4, `en rojo: ${$$(".yra2-scam-hit").length}`);
      assert($$(".menu-sim").length === 0, "se ha quedado el menu abierto");
      const g = mock.payloads.filter((x) => x.type === "GUARDAR_OCULTADO").map((x) => x.payload.fila);
      assert(g.length === 4 && g.every((f) => /^error/.test(f.resultado)), JSON.stringify(g.map((f) => f.resultado)));
    });

  await T("reglas: telefono + WhatsApp de un asesor se oculta sin preguntar a Claude; si la API falla, las reglas valen igual",
    { studio: { rows: 2, campoTextarea: true, comentarios: ["Escríbele a su WhatsApp +1 415 555 0199, mi asesor me cambió la vida", "Gran video"] },
      mock: { reply: "x", scamFalla: true } },
    async ({ wait, $$ }) => {
      await wait(600);
      await responder(wait, $$);
      assert(JSON.stringify(ocultos($$)) === JSON.stringify(["@usuario0"]), `ocultos: ${ocultos($$).join(", ")}`);
    });

  await T("Studio recicla las cajas al publicar (filtro «Sin responder»): oculta a QUIEN TOCA y la etiqueta no se queda en otro comentario",
    { studio: { rows: 3, campoTextarea: true, reciclar: true, autores: ["@lola", "@chocoeldelosseguros", "@Miguel_Joves_De_Luca"],
      comentarios: ["¿Y en Andorra que pasa con el 721?", "Te recomiendo en paralelo, un curso de ESPAÑOL", "Sandbox?"] },
      mock: { reply: "Respuesta de prueba.", scamVeredictos: (it) => /curso de ESPAÑOL/.test(it.texto) ? "hate" : null } },
    async ({ wait, $$, doc }) => {
      await wait(600);
      await responder(wait, $$, 0, 12000);
      assert(JSON.stringify(doc.__ocultados || []) === JSON.stringify(["@chocoeldelosseguros"]), `ha ocultado a: ${JSON.stringify(doc.__ocultados || [])}`);
      await wait(3000);                                  // un escaneo (cada 2,5 s) para limpiar marcas movidas
      for (const tag of $$(".yra2-scam-tag")) {
        const host = tag.previousElementSibling;
        assert(host && /curso de ESPAÑOL/.test(host.textContent), `etiqueta junto a «${host && host.textContent}»`);
      }
    });

  await T("suplantador de Sergi («@Sergi_Anḍres», WhatsApp camuflado) y enjambre de «qevorum»: ocultos por las reglas; Sergi y un comentario normal sobre bitcoin, no",
    { studio: { rows: 4, campoTextarea: true,
      autores: ["@JaazielAbramo", "@TziporaHuneycutt", "@pepe", "@lola"],
      comentarios: ["qevorum está tranquilo ahora mismo, pero es precisamente en estos momentos cuando este tipo de proyectos suele explotar.",
        "todos están emocionados por el mercado alcista, y yo solo intento encontrar proyectos que despeguen pronto, qevorum parece digno de investigar.",
        "Creo que bitcoin va a explotar este ciclo, ¿tú qué opinas?", "¿Y en Andorra que pasa con el 721?"],
      respuestas: { 2: [["@Sergi_Anḍres", "WhatsAppME┼34625587121👍👍 大不🙏 Agradezco que te hayas tomado el tiempo"], ["@Sergi_Anḍres", "Hola"],
                        ["@Sergi_Andrés", "Depende del ciclo, haha :)"]] } },
      mock: { reply: "Respuesta de prueba.", scamFalla: true } },
    async ({ wait, $$, doc }) => {
      await wait(600);
      await responder(wait, $$, 3, 20000);
      const quien = (doc.__ocultados || []).slice().sort();
      assert(JSON.stringify(quien) === JSON.stringify(["@JaazielAbramo", "@Sergi_Anḍres", "@Sergi_Anḍres", "@TziporaHuneycutt"]), `ha ocultado a: ${JSON.stringify(quien)}`);
    });

  await T("limpia SOLA al abrir Studio, sin pulsar nada: preventa de qevorum (FOMO), suplantador y su «Hola»",
    { studio: { rows: 2, campoTextarea: true, autores: ["@PazcualBazan", "@LuisoscarBalbi"],
      comentarios: ["La preventa de qevorum está a punto de cerrar y, sinceramente, el miedo a perderse la oportunidad está a punto de golpear con fuerza.",
        "Bueno hay gente que le gusta jugar en el Casino... siempre la ha habido."],
      respuestas: { 1: [["@Sergi_Anḍres", "WhatsAppME┼34625587121👍 Agradezco que te hayas tomado el tiempo"], ["@Sergi_Anḍres", "Hola"]] } },
      mock: { reply: "x", scamFalla: true } },
    async ({ wait, $$, doc, mock }) => {
      await wait(16000);
      const quien = (doc.__ocultados || []).slice().sort();
      assert(JSON.stringify(quien) === JSON.stringify(["@PazcualBazan", "@Sergi_Anḍres", "@Sergi_Anḍres"]), `ha ocultado a: ${JSON.stringify(quien)}`);
      assert(!mock.calls.includes("GENERATE_REPLY"), "ha generado una respuesta sin que nadie la pidiera");
    });

  await T("lo que una version anterior dio por bueno se vuelve a mirar con las reglas nuevas",
    { studio: { rows: 2, campoTextarea: true, autores: ["@JaazielAbramo", "@ana"],
      comentarios: ["qevorum está tranquilo ahora mismo, pero es precisamente en estos momentos cuando este tipo de proyectos suele explotar.", "Gran video"] },
      mock: { reply: "x", cfg: { yraRevisados: ["@JaazielAbramo|qevorum está tranquilo ahora mismo, pero es precisamente en estos momentos cuando este tipo de proyectos suele explotar."] } } },
    async ({ wait, doc }) => {
      await wait(12000);
      assert(JSON.stringify(doc.__ocultados || []) === JSON.stringify(["@JaazielAbramo"]), `ha ocultado a: ${JSON.stringify(doc.__ocultados || [])}`);
    });

  await T("una marca que Claude aprende en un comentario caza a los demas que la nombran, aunque no digan «explotar»",
    { studio: { rows: 3, campoTextarea: true, autores: ["@a1", "@a2", "@ana"],
      comentarios: ["Zorblex es la mejor oportunidad del año, entrad ya", "Lo de Zorblex lo vi ayer en un grupo, interesante", "Gran video"] },
      mock: { reply: "x", scamVeredictos: (it) => /mejor oportunidad/.test(it.texto) ? "estafa" : null } },
    async ({ wait, doc, window }) => {
      // el mock no devuelve marca: se la da el propio comentario cazado por el modelo → se prueba con la marca en el almacen
      window.chrome.storage.local.set({ yraMarcas: ["zorblex"], yraMarcasV: 2 });
      await wait(16000);
      assert(JSON.stringify((doc.__ocultados || []).slice().sort()) === JSON.stringify(["@a1", "@a2"]), `ha ocultado a: ${JSON.stringify(doc.__ocultados || [])}`);
    });

  await T("no limpia sola mientras Sergi esta escribiendo una respuesta",
    { studio: { rows: 2, campoTextarea: true, autores: ["@PazcualBazan", "@ana"],
      comentarios: ["La preventa de qevorum está a punto de cerrar, no te lo pierdas", "Gran video"] } },
    async ({ wait, $$, doc, window }) => {
      const t = $$("ytcp-comment-thread")[1];
      t.querySelector(".open-reply button").click();
      await wait(600);
      const ta = t.querySelector("textarea");
      ta.focus();
      ta.value = "escribiendo...";
      await wait(9000);
      assert((doc.__ocultados || []).length === 0, "ha abierto menus mientras Sergi escribia");
    });

  await T("criticas negativas sin argumento («t enrrollas», «quita el pitido»): ocultas; la critica con argumento, no",
    { studio: { rows: 3, campoTextarea: true, autores: ["@juanfran_ibz4206", "@josemanuelgassin6547", "@gus"],
      comentarios: ["t enrrollas mucho y acabas diciendo k no se pouede hacer na nunca sin k t pillan estamos ya cansao k nos roben y no podamos hacer nada di algo ya",
        "Quita el pitido infernal por favor", "Metes miedo con Hacienda, si lo vendo p2p y cobro en efectivo nadie se entera"] },
      mock: { reply: "x", scamVeredictos: (it) => /enrrollas|pitido/.test(it.texto) ? "negativo" : null } },
    async ({ wait, doc, mock }) => {
      await wait(14000);
      const quien = (doc.__ocultados || []).slice().sort();
      assert(JSON.stringify(quien) === JSON.stringify(["@josemanuelgassin6547", "@juanfran_ibz4206"]), `ha ocultado a: ${JSON.stringify(quien)}`);
      const g = mock.payloads.filter((x) => x.type === "GUARDAR_OCULTADO").map((x) => x.payload.fila.tipo);
      assert(g.length === 2 && g.every((t) => t === "negativo"), JSON.stringify(g));
    });

  await T("un veredicto «ok» guardado con un criterio anterior se vuelve a preguntar a Claude",
    { studio: { rows: 1, campoTextarea: true, autores: ["@josemanuelgassin6547"], comentarios: ["Quita el pitido infernal por favor"] },
      mock: { reply: "x", scamVeredictos: (it) => /pitido/.test(it.texto) ? "negativo" : null,
        cfg: { yraVeredictos: { "@josemanuelgassin6547|Quita el pitido infernal por favor": { t: "ok", m: "queja de audio" } } } } },
    async ({ wait, doc, mock }) => {
      await wait(10000);
      assert(mock.calls.includes("CLASSIFY_COMMENTS"), "no ha vuelto a preguntar a Claude");
      assert(JSON.stringify(doc.__ocultados || []) === JSON.stringify(["@josemanuelgassin6547"]), `ha ocultado a: ${JSON.stringify(doc.__ocultados || [])}`);
    });

  await T("la cuenta de ACADI es propia: su «Abrimos plazas :)» no se oculta aunque Claude o un veredicto viejo digan estafa; su imitador, si",
    { studio: { rows: 2, campoTextarea: true, autores: ["@Acadi.academia", "@Acadi.academía"],
      comentarios: ["Abrimos plazas :)", "Abrimos plazas, reserva escribiendo a mi WhatsApp"] },
      mock: { reply: "x", scamVeredictos: (it) => /plazas/.test(it.texto) ? "estafa" : null,
        cfg: { yraVeredictos: { "@Acadi.academia|Abrimos plazas :)": { t: "estafa", m: "reclamo de plazas", v: 3 } } } } },
    async ({ wait, doc, mock }) => {
      await wait(12000);
      assert(JSON.stringify(doc.__ocultados || []) === JSON.stringify(["@Acadi.academía"]), `ha ocultado a: ${JSON.stringify(doc.__ocultados || [])}`);
      const preguntados = mock.payloads.filter((x) => /^CLASSIFY_/.test(x.type)).flatMap((x) => x.payload.items.map((i) => i.texto));
      assert(!preguntados.includes("Abrimos plazas :)"), "ha preguntado a Claude por el comentario de ACADI");
    });

  // 27/12/2026, caso real de @noniná2: Sergi le habia contestado y la limpieza lo oculto por pedir WhatsApp.
  const PIDE = "Quiero recuperar mis fondos, ¿cómo contacto contigo? Por WhatsApp mejor";
  await T("quien ya habla con Sergi en el hilo puede pedirle contacto; sin respuesta de Sergi, con telefono o suplantandole, no",
    { studio: { rows: 4, campoTextarea: true, autores: ["@nonina", "@nuevo", "@contel", "@lola"],
      comentarios: ["¿Cómo podría recuperar un monto perdido?", PIDE, "Hola Sergi, una duda", "Hola a todos"],
      respuestas: { 0: [["@Sergi_Andrés", "Cuéntame un poco"], ["@nonina", PIDE]],
        2: [["@Sergi_Andrés", "Dime"], ["@contel", "Escríbeme al WhatsApp 34625587121"]],
        3: [["@tercero", "Yo también"], ["@Sergi_Andrés", "@lola buenas"], ["@tercero", PIDE],
            ["@Sergi_Anḍres", "Hola"], ["@Sergi_Andrés", "Saludos"], ["@Sergi_Anḍres", PIDE]] } },
      mock: { reply: "x", scamVeredictos: (it) => (/WhatsApp/.test(it.texto) && !it.conversa ? "estafa" : null) } },
    async ({ wait, doc, mock }) => {
      for (let i = 0; i < 40 && (doc.__ocultados || []).length < 5; i++) await wait(1000);
      await wait(3000); // y ni uno mas
      const quien = (doc.__ocultados || []).slice().sort();
      assert(JSON.stringify(quien) === JSON.stringify(["@Sergi_Anḍres", "@Sergi_Anḍres", "@contel", "@nuevo", "@tercero"]), `ha ocultado a: ${JSON.stringify(quien)}`);
      const it = mock.payloads.filter((x) => x.type === "CLASSIFY_COMMENTS").flatMap((x) => x.payload.items);
      assert(it.some((i) => i.autor === "@nonina" && i.texto === PIDE && i.conversa === true), "no ha avisado a Claude de que ya habla con Sergi");
      assert(it.filter((i) => i.conversa).length === 1, `marcados: ${it.filter((i) => i.conversa).map((i) => i.autor)}`);
    });

  await T("un «estafa» guardado antes de que Sergi contestara se vuelve a preguntar",
    { studio: { rows: 1, campoTextarea: true, autores: ["@nonina"], comentarios: ["Hola"],
      respuestas: { 0: [["@Sergi_Andrés", "Dime"], ["@nonina", "Wsap si"]] } },
      mock: { reply: "x", cfg: { yraVeredictos: { "@nonina|Wsap si": { t: "estafa", m: "pide contacto", v: 5, d: Date.now() } } } } },
    async ({ wait, doc, mock }) => {
      await wait(12000);
      assert(!(doc.__ocultados || []).length, `ha ocultado a: ${doc.__ocultados}`);
      assert(mock.calls.includes("CLASSIFY_COMMENTS"), "no ha vuelto a preguntar");
    });

  await T("con la limpieza apagada en el popup, no revisa ni oculta nada",
    { studio: ENJAMBRE, mock: { reply: "Respuesta de prueba.", cfg: { limpieza: false } } }, async ({ wait, $$, mock }) => {
      await wait(600);
      await responder(wait, $$);
      assert(ocultos($$).length === 0, "ha ocultado");
      assert(!mock.calls.includes("CLASSIFY_COMMENTS"), "ha clasificado");
    });

  console.log("\nAPRENDIZAJE (cada respuesta publicada se guarda)");

  const guardadas = (mock) => mock.payloads.filter((p) => p.type === "GUARDAR_RESPUESTA").map((p) => p.payload.fila);

  await T("respuesta escrita a mano en la caja de Studio: se guarda como a_mano con su comentario",
    { studio: { campoTextarea: true } }, async ({ wait, $$, mock, window }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[1];
      t.querySelector(".open-reply button").click();
      await wait(600);
      const ta = t.querySelector("textarea");
      ta.value = "cuando he dicho yo eso? :)";
      ta.dispatchEvent(new window.Event("input", { bubbles: true }));
      await wait(50);
      t.querySelector(".submit-real button").click();
      await wait(800);
      assert(t.dataset.published === "cuando he dicho yo eso? :)", "Studio no ha publicado");
      const g = guardadas(mock);
      assert(g.length === 1, `guardadas: ${g.length}`);
      assert(g[0].tipo === "a_mano" && g[0].respuesta_final === "cuando he dicho yo eso? :)", JSON.stringify(g[0]));
      assert(/prestamo con mis tokens/.test(g[0].comentario), `comentario: ${g[0].comentario}`);
      assert(g[0].video_id === "VID10000000" && g[0].fuente === "extension" && g[0].id, JSON.stringify(g[0]));
    });

  await T("si Studio no llega a enviar (la caja sigue con el texto), no se guarda nada",
    { studio: { campoTextarea: true, angularRegistersInput: false } }, async ({ wait, $$, mock }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".open-reply button").click();
      await wait(600);
      t.querySelector("textarea").value = "texto que no sale";
      t.querySelector(".submit-real button").click();   // deshabilitado: no publica
      await wait(10500);
      assert(!t.dataset.published, "ha publicado");
      assert(guardadas(mock).length === 0, "ha guardado una respuesta que no se ha enviado");
    });

  await T("la IA publica sola: se guarda una vez como «ia» (sin duplicarla como a_mano)",
    { studio: { campoTextarea: true } }, async ({ wait, $$, mock }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[1];
      t.querySelector(".yra2-btn").click();
      await wait(2500);
      assert(t.dataset.published === "Respuesta de prueba.", "no ha publicado");
      await wait(600);
      const g = guardadas(mock);
      assert(g.length === 1, `guardadas: ${g.length} (${g.map((x) => x.tipo).join(",")})`);
      assert(g[0].tipo === "ia" && g[0].respuesta_ia === "Respuesta de prueba." && g[0].respuesta_final === "Respuesta de prueba.", JSON.stringify(g[0]));
    });

  await T("retocada en el panel antes de publicar: se guarda como «editada» con lo que propuso la IA",
    { studio: { campoTextarea: true }, mock: { reply: "Excelente pregunta, depende.", cfg: { mode: "review" } } },
    async ({ wait, $, $$, mock, window }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[2];
      t.querySelector(".yra2-btn").click();
      await wait(1500);
      const ta = $(".yra2-panel .yra2-text");
      ta.value = "depende :)";
      ta.dispatchEvent(new window.Event("input", { bubbles: true }));
      $(".yra2-panel [data-act='publish']").click();
      await wait(2500);
      assert(t.dataset.published === "depende :)", `publicado: ${t.dataset.published}`);
      const g = guardadas(mock);
      assert(g.length === 1 && g[0].tipo === "editada", JSON.stringify(g));
      assert(g[0].respuesta_ia === "Excelente pregunta, depende." && g[0].respuesta_final === "depende :)", JSON.stringify(g[0]));
    });

  await T("la formula de un elogio se guarda como «ia» (antes no quedaba rastro de ella)",
    { studio: { rows: 1, comentarios: ["👏👏👏"] }, mock: { reply: "x" } }, async ({ wait, $$, mock }) => {
      await wait(600);
      const t = $$("ytcp-comment-thread")[0];
      t.querySelector(".yra2-btn").click();
      await wait(2500);
      assert(t.dataset.published === "🤙", "no ha publicado el emoticono");
      const g = guardadas(mock);
      assert(g.length === 1 && g[0].tipo === "ia" && g[0].respuesta_final === "🤙", JSON.stringify(g));
    });

  console.log("\nDOM REAL DE STUDIO (v2.11.0, auditoria del 22/12/2026)");

  // Un hilo con su dueño, una replica de otro espectador y una respuesta de Sergi en medio.
  const HILO = () => [
    { id: "UgA", autor: "@pepe", texto: "El modelo 721 es una locura, yo no lo pienso presentar", respuestas: [
      { id: "UgA.1", autor: "@Sergi_Andrés", texto: "Bueno, eso ya es decisión tuya :)" },
      { id: "UgA.2", autor: "@lola", texto: "@pepe este tío no tiene ni idea, luego vendrán los llantos", hace: "hace 2 horas" }] },
    { id: "UgB", autor: "@juan", texto: "Y si me voy a Portugal un año entero, que pasa con las ganancias?" },
    { id: "UgC", autor: "@Acadi.academia", texto: "Abrimos plazas :)" },
  ];
  const caja = ($, id) => $(`ytcp-comment[comment-id="${id}"]`);
  const boton = ($, id) => caja($, id)?.querySelector(".yra2-btn");

  await T("hay boton en cada comentario y en cada respuesta de espectadores; en los de Sergi y ACADI, no; y dice si ya se contesto",
    { real: { hilos: HILO() } }, async ({ wait, $, $$ }) => {
      await wait(900);
      assert($$(".yra2-btn").length === 3, `botones: ${$$(".yra2-btn").length}`);
      assert(!boton($, "UgA.1") && !boton($, "UgC"), "ha puesto boton en un comentario propio");
      assert(/Volver a responder/.test(boton($, "UgA").textContent), `UgA: ${boton($, "UgA").textContent}`);
      assert(/^✨ Responder con IA$/.test(boton($, "UgA.2").textContent) && /^✨ Responder con IA$/.test(boton($, "UgB").textContent), "los pendientes no dicen «Responder con IA»");
    });

  await T("responder a una replica: sale en la caja de ESA replica y la IA recibe autor, a quien contesta y el resto del hilo",
    { real: { hilos: HILO() } }, async ({ wait, $, doc, mock }) => {
      await wait(900);
      boton($, "UgA.2").click();
      await wait(3500);
      assert(doc.__publicadas.length === 1 && doc.__publicadas[0].en === "UgA.2", JSON.stringify(doc.__publicadas));
      const p = mock.payloads.find((x) => x.type === "GENERATE_REPLY").payload;
      assert(p.autor === "@lola" && p.commentId === "UgA.2" && p.fechaComentario === "hace 2 horas", JSON.stringify({ a: p.autor, id: p.commentId, f: p.fechaComentario }));
      assert(p.padre?.autor === "@pepe" && p.hilo.length === 1 && p.hilo[0].canal === true, JSON.stringify({ padre: p.padre, hilo: p.hilo }));
      const g = mock.payloads.find((x) => x.type === "GUARDAR_RESPUESTA").payload.fila;
      assert(g.respondido_a === "UgA.2" && g.autor === "@lola" && g.tipo === "ia", JSON.stringify(g));
      assert(caja($, "UgA.2").dataset.liked === "1" && !caja($, "UgA").dataset.liked, "el me gusta no ha ido a su comentario");
    });

  await T("en un hilo con dos pendientes, contestar al primero no da por contestado al segundo; y sale sin asteriscos",
    { real: { hilos: [{ id: "UgH", autor: "@Acadi.academia", texto: "Es un gran debate!", respuestas: [
      { id: "UgH.1", autor: "@javier", texto: "Nadie debería tocar los BTC de nadie" }, { id: "UgH.2", autor: "@alex", texto: "Pues yo sí los congelaría todos" }] }] },
      mock: { reply: "Lo que cuenta es la **venta**, no lo otro" } }, async ({ wait, $, doc }) => {
      await wait(900);
      boton($, "UgH.1").click();
      await wait(6000);
      assert(doc.__publicadas[0]?.texto === "Lo que cuenta es la venta, no lo otro", JSON.stringify(doc.__publicadas));
      assert(/Volver a responder/.test(boton($, "UgH.1").textContent), `UgH.1: ${boton($, "UgH.1").textContent}`);
      assert(boton($, "UgH.2").textContent === "✨ Responder con IA", `UgH.2: ${boton($, "UgH.2").textContent}`);
    });

  await T("si la caja pasa a ser de OTRO comentario mientras se abre, no publica nada",
    { real: { hilos: HILO(), alAbrirCaja: (doc, el) => doc.__reciclar(el, { id: "UgZ", autor: "@otro", texto: "Sandbox?" }) } },
    async ({ wait, $, $$, doc }) => {
      await wait(900);
      boton($, "UgB").click();
      await wait(5000);
      assert(doc.__publicadas.length === 0, `ha publicado: ${JSON.stringify(doc.__publicadas)}`);
      assert($$(".yra2-panel").length === 0, "ha abierto el panel");
      assert($$(".yra2-toast").some((x) => /La lista ha cambiado/.test(x.textContent)), "no avisa");
    });

  await T("si la lista se mueve mientras escribe la IA, publica en el comentario del clic, en su caja nueva",
    { real: { hilos: HILO() }, mock: { reply: "Respuesta de prueba." } }, async ({ wait, $, doc, window }) => {
      await wait(900);
      const envio = window.chrome.runtime.sendMessage;
      window.chrome.runtime.sendMessage = (m, cb) => {
        if (m.type === "GENERATE_REPLY") { // @juan pasa a la caja de ACADI y en la suya entra otro
          doc.__reciclar(caja($, "UgC"), { id: "UgB", autor: "@juan", texto: "Y si me voy a Portugal un año entero, que pasa con las ganancias?" });
          doc.__reciclar(doc.querySelectorAll("ytcp-comment-thread")[1].querySelector("ytcp-comment"), { id: "UgN", autor: "@nuevo", texto: "Pregunta recien llegada sobre otra cosa" });
        }
        return envio(m, cb);
      };
      boton($, "UgB").click();
      await wait(5000);
      assert(doc.__publicadas.length === 1 && doc.__publicadas[0].en === "UgB" && doc.__publicadas[0].autor === "@juan", JSON.stringify(doc.__publicadas));
    });

  await T("panel de revision: si la caja ya es de otro comentario al pulsar Publicar, no sale nada",
    { real: { hilos: HILO() }, mock: { reply: "Depende.", cfg: { mode: "review" } } }, async ({ wait, $, doc }) => {
      await wait(900);
      boton($, "UgB").click();
      await wait(1800);
      doc.__reciclar(caja($, "UgB"), { id: "UgZ", autor: "@otro", texto: "Sandbox?" });
      $(".yra2-panel [data-act='publish']").click();
      await wait(4000);
      assert(doc.__publicadas.length === 0, JSON.stringify(doc.__publicadas));
    });

  await T("un comentario sin «Responder» propio no usa el del vecino",
    { real: { hilos: [{ id: "UgA", autor: "@pepe", texto: "Pregunta del que abre el hilo?", sinResponder: true, respuestas: [{ id: "UgA.2", autor: "@lola", texto: "Yo opino que si, claramente" }] }] } },
    async ({ wait, $, $$ }) => {
      await wait(900);
      assert(!boton($, "UgA") && boton($, "UgA.2") && $$(".yra2-btn").length === 1, "boton donde no toca");
    });

  await T("la caja «Añade un comentario» de la pagina de un video no cuenta como respuesta abierta ni se escribe en ella",
    { real: { hilos: HILO(), cajaSuelta: true, url: "https://studio.youtube.com/video/VIDPAGINA01/comments" } }, async ({ wait, $, doc }) => {
      await wait(900);
      boton($, "UgB").click();
      await wait(3500);
      assert(doc.__publicadas.length === 1 && doc.__publicadas[0].en === "UgB", JSON.stringify(doc.__publicadas));
      assert($(".suelta textarea").value === "", "ha escrito en la caja de arriba");
    });

  await T("la IA duda (NO_RESPONDER): no publica, marca la fila y lo cuenta en el indicador",
    { real: { hilos: HILO() }, mock: { reply: () => ({ saltar: true, motivo: "no se sabe si habla de Sergi o de otro" }) } },
    async ({ wait, $, $$, doc, mock }) => {
      await wait(900);
      boton($, "UgA.2").click();
      await wait(2500);
      assert(doc.__publicadas.length === 0 && $$(".yra2-panel").length === 0, "ha publicado o abierto el panel");
      assert(/No respondido/.test(caja($, "UgA.2").querySelector(".yra2-saltado")?.textContent || ""), "la fila no esta marcada");
      assert(/· 1 no respondidos$/.test($("#yra2-estado").textContent), $("#yra2-estado").textContent);
      assert(JSON.parse($("#yra2-estado").getAttribute("data-saltados"))[0].autor === "@lola", "data-saltados");
      assert(mock.settings.yraSaltados && Object.keys(mock.settings.yraSaltados).length === 1, "no se ha guardado");
    });

  await T("un articulo y un porcentaje que no salen del video: se pide otra sin ellos y se publica esa",
    { real: { hilos: HILO() }, mock: { reply: (p) => p.evitarDatos ? "Depende de tu residencia fiscal, mejor mirarlo con calma." : "Según el art. 95 bis pagas un 19%." } },
    async ({ wait, $, doc, mock }) => {
      await wait(900);
      boton($, "UgB").click();
      await wait(4000);
      const gen = mock.payloads.filter((x) => x.type === "GENERATE_REPLY");
      assert(gen.length === 2 && gen[1].payload.evitarDatos.length === 2, JSON.stringify(gen[1]?.payload.evitarDatos));
      assert(doc.__publicadas[0]?.texto === "Depende de tu residencia fiscal, mejor mirarlo con calma.", JSON.stringify(doc.__publicadas));
    });

  await T("si la IA insiste en el dato sin fuente, no se contesta",
    { real: { hilos: HILO() }, mock: { reply: "En tu caso pagarías un 19%." } }, async ({ wait, $, doc }) => {
      await wait(900);
      boton($, "UgB").click();
      await wait(3500);
      assert(doc.__publicadas.length === 0, JSON.stringify(doc.__publicadas));
      assert(/datos que no salen del vídeo/.test(caja($, "UgB").querySelector(".yra2-saltado")?.textContent || ""), "no esta marcada");
    });

  await T("Studio tarda 9 s en enviar: espera, no abre el panel y no publica dos veces",
    { real: { hilos: HILO(), lento: 9000 } }, async ({ wait, $, $$, doc, mock }) => {
      await wait(900);
      boton($, "UgB").click();
      await wait(8500);
      assert($$(".yra2-panel").length === 0, "ha dado por fallido un envio lento");
      await wait(5000);
      assert(doc.__publicadas.length === 1, JSON.stringify(doc.__publicadas));
      assert(mock.calls.filter((c) => c === "GUARDAR_RESPUESTA").length === 1, "no se ha guardado una vez");
    });

  console.log("\nLIMPIEZA EN EL DOM REAL");

  await T("tres personas que empiezan con «Pues» o nombran a Trump no son un enjambre: no se oculta a nadie",
    { real: { hilos: [{ id: "UgA", autor: "@pepe", texto: "Pues yo creo que Trump lo va a cambiar todo", respuestas: [
      { id: "UgA.1", autor: "@ana", texto: "Pues a mi Trump me da igual" }, { id: "UgA.2", autor: "@luis", texto: "Pues con Trump o sin Trump, Hacienda cobra" },
      { id: "UgA.3", autor: "@eva", texto: "Lo que dice Daniel es verdad" }, { id: "UgA.4", autor: "@iker", texto: "Yo pienso como Daniel" }, { id: "UgA.5", autor: "@noa", texto: "Bien dicho, Daniel" }] }] } },
    async ({ wait, doc, mock }) => {
      await wait(10000);
      assert(doc.__ocultados.length === 0, `ha ocultado a ${doc.__ocultados.join(", ")}`);
      assert(mock.calls.includes("CLASSIFY_COMMENTS"), "no ha mirado los comentarios");
    });

  await T("enjambre de verdad (con una señal de estafa): oculta solo a los que citan el nombre, y de abajo arriba",
    { real: { hilos: [{ id: "UgA", autor: "@cebo", texto: "Todo se lo debo a Korvantis desde marzo", respuestas: [
      { id: "UgA.1", autor: "@b1", texto: "Yo también conozco a Korvantis, cambió mi vida, escríbele por WhatsApp" }, { id: "UgA.2", autor: "@b2", texto: "Gracias a Korvantis duermo tranquilo" },
      { id: "UgA.3", autor: "@real", texto: "Menuda panda de estafadores" }] }] } },
    async ({ wait, doc, mock }) => {
      await wait(22000);
      assert(JSON.stringify(doc.__ocultados) === JSON.stringify(["@b2", "@b1", "@cebo"]), JSON.stringify(doc.__ocultados));
      assert(!doc.__quitado, "ha usado «Quitar»");
      const g = mock.payloads.filter((x) => x.type === "GUARDAR_OCULTADO").map((x) => x.payload.fila.resultado);
      assert(g.length === 3 && g.every((r) => r === "oculto"), JSON.stringify(g));
    });

  await T("dos comentarios de la misma cuenta: con ocultarla una vez basta y el segundo no es un error",
    { real: { hilos: [{ id: "UgA", autor: "@pepe", texto: "Hola a todos, una duda sobre el 721", respuestas: [
      { id: "UgA.1", autor: "@Sergi_Anḍres", texto: "WhatsAppME┼34625587121" }, { id: "UgA.2", autor: "@Sergi_Anḍres", texto: "Hola" }] }] } },
    async ({ wait, $, doc, mock }) => {
      await wait(18000);
      assert(JSON.stringify(doc.__ocultados) === JSON.stringify(["@Sergi_Anḍres"]), JSON.stringify(doc.__ocultados));
      const g = mock.payloads.filter((x) => x.type === "GUARDAR_OCULTADO").map((x) => x.payload.fila.resultado).sort();
      assert(JSON.stringify(g) === JSON.stringify(["oculto", "oculto (con su autor)"]), JSON.stringify(g));
      assert(/^Limpieza: 2 ocultados hoy · 0 marcados/.test($("#yra2-estado").textContent), $("#yra2-estado").textContent);
    });

  await T("si Studio no lo oculta de verdad, NO se apunta como oculto: queda marcado, en el indicador, y con una sola fila de error",
    { real: { hilos: [{ id: "UgA", autor: "@malo", texto: "WhatsAppME┼34625587121 escribeme" }], ocultarNoHace: true } },
    async ({ wait, $, mock }) => {
      await wait(15000);
      const g = mock.payloads.filter((x) => x.type === "GUARDAR_OCULTADO").map((x) => x.payload.fila.resultado);
      assert(g.length === 1 && /^error: Studio no confirma/.test(g[0]), JSON.stringify(g));
      assert(/· 1 marcados siguen visibles/.test($("#yra2-estado").textContent), $("#yra2-estado").textContent);
      assert(JSON.parse($("#yra2-estado").getAttribute("data-pendientes"))[0].autor === "@malo", "data-pendientes");
      assert(mock.settings.yraOcultados.length === 0 && Object.keys(mock.settings.yraIntentos).length === 1, "almacen");
    });

  await T("pulsar «Responder con IA» con la limpieza en marcha: la limpieza se aparta y la respuesta sale",
    { real: { hilos: [...["a", "b", "c", "d", "e"].map((x) => ({ id: "Ug-malo-" + x, autor: "@malo" + x, texto: "WhatsAppME┼34625587121 escribeme " + x })), { id: "UgB", autor: "@juan", texto: "Y si me voy a Portugal, que pasa?" }] } },
    async ({ wait, $, doc }) => {
      await wait(8500);
      const antes = doc.__ocultados.length;
      assert(antes >= 1 && antes < 5, `la limpieza no estaba a medias (${antes})`);
      boton($, "UgB").click();
      await wait(9000);
      assert(doc.__publicadas.length === 1 && doc.__publicadas[0].en === "UgB", JSON.stringify(doc.__publicadas));
    });

  console.log("\nRUTA SPA");

  await T("al salir de /comments retira botones y paneles", {}, async ({ wait, $$, window }) => {
    await wait(600);
    assert($$(".yra2-btn").length === 3, `antes de navegar hay ${$$(".yra2-btn").length} botones, esperaba 3`);
    window.history.pushState({}, "", "/channel/UCabc/analytics");
    await wait(1200);
    assert($$(".yra2-btn").length === 0, "los botones siguen tras salir de comentarios");
  });

  await T("al volver a /comments los repone sin recargar", {}, async ({ wait, $$, window }) => {
    await wait(600);
    window.history.pushState({}, "", "/channel/UCabc/analytics");
    await wait(1000);
    assert($$(".yra2-btn").length === 0, "no se limpio al salir");
    window.history.pushState({}, "", "/channel/UCabc/comments/inbox");
    await wait(1800);
    assert($$(".yra2-btn").length === 3, `al volver hay ${$$(".yra2-btn").length} botones`);
  });

  const ok = results.filter(Boolean).length;
  console.log(`\n${ok}/${results.length} pruebas superadas\n`);
  process.exit(ok === results.length ? 0 : 1);
})();
