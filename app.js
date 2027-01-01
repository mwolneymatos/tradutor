"use strict";
// Tradutor de conversa: segura-se um botão, fala-se, solta-se, e sai a tradução em voz alta (Gemini Live Translate).
const SERVIDOR = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=";
const TAXA_MIC = 16000, TAXA_VOZ = 24000, BLOCO = 1600, MAX_FALA = 60000, LIMIAR = 200, MAX_MUDO = 6000;
const $ = (id) => document.getElementById(id);
const guarda = {
  ler(k, p) { try { return localStorage.getItem("tradutor." + k) ?? p; } catch { return p; } },
  por(k, v) { try { localStorage.setItem("tradutor." + k, v); return true; } catch { return false; } },
  tirar(k) { try { localStorage.removeItem("tradutor." + k); } catch { /* sem memória no navegador */ } },
};

let chave = guarda.ler("chave", "");
let ctx = null, moduloPronto = null, atual = null, ultima = null;
const caixa = new Audio();   // canal de música e vídeo: no iPhone, não se cala com a chave de silêncio
let aoTerminar = null, fonteWeb = null;
// Formas de devolver o som depois do microfone. O teste de som da primeira tela guarda a que funcionar no aparelho.
// eco: filtro de eco do microfone; sessao: modo de som na hora de falar; dorme: desliga o leitor do microfone; web: toca por Web Audio.
const METODOS = [
  { eco: false, sessao: "playback", dorme: true },
  { eco: true, sessao: "playback", dorme: true },
  { eco: false, sessao: "auto", dorme: true },
  { eco: false, sessao: "play-and-record", dorme: false },
  { eco: false, sessao: "playback", dorme: false, web: true },
];
let metodo = METODOS[+guarda.ler("metodo", 0)] ?? METODOS[0];
const lingua = [guarda.ler("lingua0", "pt-BR"), guarda.ler("lingua1", "en")].map((c, i) => { const k = LINGUAS.findIndex((l) => l[0] === c); return k < 0 ? i : k; });
if (lingua[0] === lingua[1]) { lingua[0] = 0; lingua[1] = 1; }

// ---------- Contas de som ----------
function paraBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}
function deBase64(t) {
  const s = atob(t.replace(/-/g, "+").replace(/_/g, "/")), b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return new Int16Array(b.buffer, 0, b.length >> 1);
}
// Passa o som do microfone (44,1 ou 48 mil amostras por segundo) para 16 mil, pela média de cada trecho.
const SILENCIO = paraBase64(new Uint8Array(BLOCO * 2));
class Redutor {
  constructor(taxa) { this.passo = taxa / TAXA_MIC; this.soma = 0; this.n = 0; this.pos = 0; }
  passar(e, sai) {
    for (const x of e) {
      this.soma += x; this.n++; this.pos++;
      if (this.pos >= this.passo) {
        this.pos -= this.passo;
        const v = Math.max(-1, Math.min(1, this.soma / this.n));
        sai(Math.round(v * 32767)); this.soma = 0; this.n = 0;
      }
    }
  }
}

// ---------- Tela ----------
function fase(t) { $("fase").textContent = t; }
function recado(t) { $("recado").textContent = t; if (t) fase(""); }
function botao(lado, classe) { for (const i of [0, 1]) $("fala" + i).className = "fala" + (i === lado && classe ? " " + classe : ""); document.body.classList.toggle("ouvindo", classe === "viva"); }
function desenharLinguas() {
  for (const i of [0, 1]) {
    const l = LINGUAS[lingua[i]], b = $("fala" + i);
    b.children[0].textContent = l[2]; b.children[1].textContent = l[3]; b.lang = l[0];
    $("lingua" + i).replaceChildren(...LINGUAS.map((x, k) => { const o = new Option(x[1], k, false, k === lingua[i]); o.disabled = k === lingua[1 - i]; return o; }));
  }
}
function escrever(s) {
  $("original").textContent = s.original; $("original").lang = s.de; $("traducao").textContent = s.traducao; $("traducao").lang = s.para;
  $("textos").scrollTop = $("textos").scrollHeight;
}
function inicio(erro = "") {
  encerrar(atual); calar();
  $("conversa").hidden = true; $("inicio").hidden = false;
  $("pedeChave").hidden = !!chave; $("apagar").hidden = !chave; $("erroInicio").textContent = erro;
}

// ---------- Som ----------
function modoDeSom(tipo) { try { if (navigator.audioSession) navigator.audioSession.type = tipo; } catch { /* navegador sem esse ajuste */ } }
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
let vezDoMic = 0;   // se o microfone voltar a ser usado, a troca de saída em andamento desiste
function ouvir() { vezDoMic++; modoDeSom(metodo.sessao === "auto" ? "auto" : "play-and-record"); return navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: metodo.eco, noiseSuppression: metodo.eco, autoGainControl: true } }); }
const acordar = () => ctx.state === "running" ? null : Promise.race([ctx.resume(), espera(1000)]);
// Depois de parado o microfone: muda o modo de som e dá tempo ao aparelho de trocar a saída.
async function prepararSaida() {
  const vez = vezDoMic;
  if (metodo.dorme) await Promise.race([ctx.suspend(), espera(500)]);
  if (vez !== vezDoMic) return;
  modoDeSom(metodo.sessao); await espera(300);
}
// Meio segundo mudo antes da voz: o aparelho termina de ligar o alto-falante sem comer a primeira palavra.
const comFolga = (a) => new Array(TAXA_VOZ / 2).fill(0).concat(a);
function calar() { aoTerminar = null; caixa.pause(); if (fonteWeb) { fonteWeb.onended = null; fonteWeb.stop(); fonteWeb = null; } }
function paraWav(a) {
  const d = new DataView(new ArrayBuffer(44 + a.length * 2)), txt = (p, x) => [...x].forEach((c, i) => d.setUint8(p + i, c.charCodeAt(0)));
  txt(0, "RIFF"); d.setUint32(4, 36 + a.length * 2, true); txt(8, "WAVEfmt "); d.setUint32(16, 16, true); d.setUint16(20, 1, true); d.setUint16(22, 1, true);
  d.setUint32(24, TAXA_VOZ, true); d.setUint32(28, TAXA_VOZ * 2, true); d.setUint16(32, 2, true); d.setUint16(34, 16, true); txt(36, "data"); d.setUint32(40, a.length * 2, true);
  for (let i = 0; i < a.length; i++) d.setInt16(44 + i * 2, a[i], true);
  return new Blob([d], { type: "audio/wav" });
}
// Toca um trecho; "fim" é chamado quando ele acaba. A promessa falha se o navegador recusar o som.
async function tocar(a, fim) {
  if (!metodo.web) return tocarNaCaixa(a, fim);
  calar(); await acordar();
  const b = ctx.createBuffer(1, a.length, TAXA_VOZ), c = b.getChannelData(0);
  for (let i = 0; i < a.length; i++) c[i] = a[i] / 32768;
  const f = fonteWeb = ctx.createBufferSource(); f.buffer = b; f.connect(ctx.destination);
  f.onended = () => { fonteWeb = null; fim?.(); }; f.start();
}
function tocarNaCaixa(a, fim) {
  calar();
  if (caixa.src) URL.revokeObjectURL(caixa.src);
  caixa.src = URL.createObjectURL(paraWav(a)); aoTerminar = fim;
  return caixa.play();
}
caixa.onended = () => { const f = aoTerminar; aoTerminar = null; f?.(); };
caixa.onerror = () => { const f = aoTerminar; aoTerminar = null; f?.(); };
// Onde cortar a voz que ainda está chegando: na pausa mais funda da segunda metade (0,15 s), para não partir palavra.
function pontoDeCorte(v) {
  let melhor = v.length, menor = Infinity;
  for (let i = v.length >> 1; i + 3600 <= v.length; i += 480) {
    let e = 0; for (let k = i; k < i + 3600; k += 4) e += Math.abs(v[k]);
    if (e < menor) { menor = e; melhor = i + 1800; }
  }
  return melhor;
}
const plim = () => Int16Array.from({ length: 9600 }, (_, i) => 9000 * Math.exp(-(i % 4800) / 1500) * Math.sin(i * 2 * Math.PI * (i < 4800 ? 660 : 880) / TAXA_VOZ));
// Guarda a voz recebida; silêncio além de 0,25 s não se guarda.
function guardarVoz(s, a) {
  let som = false; const v = [];
  for (const x of a) {
    if (x > LIMIAR || x < -LIMIAR) { s.mudo = 0; som = true; } else if (++s.mudo > MAX_MUDO) continue;
    v.push(x);
  }
  for (const x of v) s.voz.push(x);
  if (som) { s.houveSom = true; s.tSom = performance.now(); }
}

// ---------- Uma fala: microfone, serviço e tradução ----------
function soltarMicrofone(s) {
  s.fluxo?.getTracks().forEach((t) => t.stop());
  s.fonte?.disconnect(); s.no?.disconnect();
  if (s.no) s.no.port.onmessage = null;
  s.fluxo = s.fonte = s.no = null;
}
function encerrar(s) {
  if (!s || s.morta) return;
  s.morta = true; clearInterval(s.relogio); soltarMicrofone(s);
  if (s.ws) { s.ws.onmessage = s.ws.onclose = s.ws.onerror = null; try { s.ws.close(1000); } catch { /* já fechada */ } }
  if (atual === s) atual = null;
  botao(-1);
}
function falhar(s, t) { encerrar(s); recado(t); }

async function comecarFala(lado) {
  encerrar(atual); calar(); recado(""); $("repetir").hidden = true;
  const s = atual = { lado, de: LINGUAS[lingua[lado]][0], para: LINGUAS[lingua[1 - lado]][0], original: "", traducao: "", fala: [], enviado: 0,
    voz: [], tocado: 0, mudo: 0, tSom: 0, houveSom: false, tocandoAgora: false, solta: false, aceito: false, silencio: 0, fimEnviado: false, recebeuTudo: false, morta: false };
  escrever(s); botao(lado, "abrindo"); fase("Espere...");
  if (!navigator.onLine) return falhar(s, "Sem internet. Confira o Wi-Fi ou os dados do celular.");
  try {
    const fluxo = await ouvir();
    if (s.morta) { fluxo.getTracks().forEach((t) => t.stop()); return; }
    s.fluxo = fluxo;
    await acordar();
    await moduloPronto;
    if (s.morta) return;
    s.fonte = ctx.createMediaStreamSource(fluxo); s.no = new AudioWorkletNode(ctx, "gravador", { numberOfOutputs: 0 });
    const redutor = new Redutor(ctx.sampleRate);
    s.no.port.onmessage = (e) => {
      let pico = 0;
      redutor.passar(e.data, (x) => { s.fala.push(x); pico = Math.max(pico, Math.abs(x)); });
      s.pico = Math.max((s.pico || 0) * 0.92, pico);
      $("forca").firstElementChild.style.transform = `scaleX(${Math.min(1, s.pico / 16000)})`;
    };
    s.fonte.connect(s.no);
  } catch (e) {
    if (s.morta) return;
    return falhar(s, e.name === "NotAllowedError" ? "O microfone está bloqueado. Libere-o nos Ajustes do iPhone, em Safari, Microfone." : "Não consegui abrir o microfone. Feche outro aplicativo que o esteja usando e tente de novo.");
  }
  s.tFala = performance.now();
  botao(lado, "viva"); fase("Fale agora");
  ligar(s);
  s.relogio = setInterval(() => andar(s), 50);
}

function ligar(s) {
  s.tLigou = performance.now();
  const ws = s.ws = new WebSocket(SERVIDOR + encodeURIComponent(chave));
  ws.binaryType = "arraybuffer";
  ws.onopen = () => ws.send(JSON.stringify({ setup: {
    model: "models/gemini-4-live-translate", inputAudioTranscription: {}, outputAudioTranscription: {},
    generationConfig: { responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
      translationConfig: { targetLanguageCode: s.para, echoTargetLanguage: true } } } }));
  ws.onmessage = (e) => { if (!s.morta) receber(s, typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data)); };
  ws.onclose = (e) => {
    if (s.morta) return;
    if (s.houveSom) { s.recebeuTudo = true; return; }
    const r = e.reason || "";
    if (/api key|API_KEY|permission/i.test(r)) falhar(s, "O Google recusou a chave. Em Ajustes, apague-a e digite outra.");
    else if (/quota|exhausted|limit/i.test(r)) falhar(s, "O limite grátis acabou por enquanto. Tente mais tarde.");
    else falhar(s, s.aceito ? "A ligação caiu antes da tradução. Tente de novo." : "O Google não respondeu. Confira a internet e tente de novo.");
  };
}

function receber(s, texto) {
  let m; try { m = JSON.parse(texto); } catch { return; }
  if (m.setupComplete) s.aceito = true;
  const c = m.serverContent; if (!c) return;
  s.original += c.inputTranscription?.text ?? ""; s.traducao += c.outputTranscription?.text ?? "";
  for (const p of c.modelTurn?.parts ?? []) if (p.inlineData?.data) guardarVoz(s, deBase64(p.inlineData.data));
  if (c.outputTranscription?.text) s.tTexto = performance.now();
  escrever(s);
}

function soltarFala() {
  const s = atual;
  if (!s || s.solta) return;
  if (!s.tFala || performance.now() - s.tFala < 400) return falhar(s, "Segure o botão, espere ficar vermelho, fale e solte no fim.");
  s.solta = true;
  setTimeout(() => {                       // aproveita o fim da última palavra
    if (s.morta) return;
    soltarMicrofone(s); prepararSaida().then(() => { s.saidaPronta = true; });
    s.falaAcabou = true; s.tSoltou = performance.now(); botao(-1); fase("Traduzindo...");
  }, 200);
}

function andar(s) {
  if (s.morta) return;
  const agora = performance.now();
  if (!s.solta && agora - s.tFala > MAX_FALA) soltarFala();
  if (!s.aceito) { if (agora - s.tLigou > 12000 && s.falaAcabou) falhar(s, "O Google não respondeu. Confira a internet e tente de novo."); return; }
  if (!s.recebeuTudo && s.ws.readyState === WebSocket.OPEN) {
    while (s.fala.length - s.enviado >= BLOCO || (s.falaAcabou && s.fala.length > s.enviado)) {
      const b = Int16Array.from(s.fala.slice(s.enviado, s.enviado + BLOCO)); s.enviado += b.length;
      s.ws.send(JSON.stringify({ realtimeInput: { audio: { data: paraBase64(new Uint8Array(b.buffer)), mimeType: "audio/pcm;rate=16000" } } }));
    }
    // Depois da fala, manda silêncio no ritmo normal, para o serviço terminar a frase; só então avisa o fim.
    if (s.falaAcabou && !s.fimEnviado) {
      s.tSilencio ??= agora;
      for (; s.silencio * 100 <= agora - s.tSilencio; s.silencio++) s.ws.send(JSON.stringify({ realtimeInput: { audio: { data: SILENCIO, mimeType: "audio/pcm;rate=16000" } } }));
    }
    const calado = agora - Math.max(s.tSilencio ?? agora, s.tSom, s.tTexto ?? 0);
    if (s.falaAcabou && !s.fimEnviado && (calado > 2500 || agora - s.tSilencio > 60000)) { s.ws.send('{"realtimeInput":{"audioStreamEnd":true}}'); s.fimEnviado = true; s.tFim = agora; }
  }
  if (s.fimEnviado && !s.recebeuTudo) {
    const limite = s.houveSom ? 2500 : 10000;
    if (agora - Math.max(s.tFim, s.tSom, s.tTexto ?? 0) > limite || agora - s.tFim > 90000) {
      if (!s.houveSom) return falhar(s, "Não ouvi nenhuma fala. Fale mais perto do celular e tente de novo.");
      s.recebeuTudo = true;
    }
  }
  if (!s.falaAcabou) return;
  const falta = s.voz.length - s.tocado, parou = s.recebeuTudo || agora - Math.max(s.tSom, s.tSoltou) > 1200;   // junta a fala toda e toca de uma vez, sem emendas
  if (falta && s.saidaPronta && !s.tocandoAgora && (parou || falta >= 8 * TAXA_VOZ)) {
    const v = s.voz.slice(s.tocado), n = parou ? v.length : pontoDeCorte(v);
    const trecho = s.tocado ? v.slice(0, n) : comFolga(v.slice(0, n));
    s.tocado += n; s.tocandoAgora = true; fase("Falando...");
    tocar(trecho, () => { s.tocandoAgora = false; }).catch((e) => { if (!s.morta && e.name !== "AbortError") { s.semSom = true; s.tocandoAgora = false; } });
  }
  if (!falta && !s.tocandoAgora && !s.recebeuTudo) fase("Traduzindo...");
  if (s.recebeuTudo && !falta && !s.tocandoAgora) {
    ultima = s.voz; encerrar(s); fase(""); $("repetir").hidden = false;
    if (s.semSom) recado("O iPhone não deixou a voz sair sozinha. Toque em Ouvir de novo.");
  }
}

// ---------- Ligações da tela ----------
// Abre o som e o microfone dentro do toque, como o iPhone exige. Devolve se deu certo.
async function abrirSom() {
  const nova = $("chave").value.trim();
  if (!chave && !nova) { $("erroInicio").textContent = "Cole a chave do Google para começar."; return false; }
  if (!chave) { chave = nova; $("chave").value = ""; guarda.por("chave", chave); }
  $("erroInicio").textContent = "";
  try {
    if (!ctx) { ctx = new (window.AudioContext || window.webkitAudioContext)(); moduloPronto = ctx.audioWorklet.addModule("gravador.js"); }
    ctx.resume(); modoDeSom("playback");
    await Promise.race([new Promise((r) => tocarNaCaixa(plim(), r).catch(r)), espera(1500)]);  // libera o som e mostra que ele sai
    (await ouvir()).getTracks().forEach((t) => t.stop());  // pede a licença já aqui
    await moduloPronto; await prepararSaida();
    return true;
  } catch (e) {
    inicio(e.name === "NotAllowedError" ? "Sem o microfone, não há tradução. Toque em Começar e permita o uso." : "Este navegador não abriu o microfone. No iPhone, use o Safari.");
    return false;
  }
}
$("comecar").onclick = async () => {
  if (!await abrirSom()) return;
  $("inicio").hidden = true; $("conversa").hidden = false; recado("");
  if (!$("traducao").textContent) fase("Segure, fale e solte");
};

// ---------- Teste de som ----------
let nTeste = 0, notas = [];
const bipes = () => Int16Array.from({ length: 48000 }, (_, i) => (i % 16000 < 9600 ? 14000 : 0) * Math.sin(i * 2 * Math.PI * 700 / TAXA_VOZ));
async function rodarTeste() {
  metodo = METODOS[nTeste]; $("respostas").hidden = true;
  $("passo").textContent = `Forma ${nTeste + 1} de ${METODOS.length}: usando o microfone...`;
  let r = "tocou";
  try {
    const fluxo = await ouvir(); await acordar();
    const fonte = ctx.createMediaStreamSource(fluxo), no = new AudioWorkletNode(ctx, "gravador", { numberOfOutputs: 0 });
    fonte.connect(no); await espera(2000);
    fluxo.getTracks().forEach((t) => t.stop()); fonte.disconnect(); no.disconnect();
    await prepararSaida(); await espera(700);
    $("passo").textContent = `Forma ${nTeste + 1} de ${METODOS.length}: tocando três bipes...`;
    await Promise.race([new Promise((ok, no) => tocar(bipes(), ok).catch(no)), espera(4000).then(() => { r = "não terminou"; })]);
  } catch (e) { r = e.name; }
  notas.push(`${nTeste + 1}: ${r}, ${navigator.audioSession?.type ?? "sem modo"}, ${ctx.state}, ${ctx.sampleRate}`);
  $("passo").textContent = `Forma ${nTeste + 1} de ${METODOS.length}: você ouviu três bipes?`; $("respostas").hidden = false;
}
$("testar").onclick = async () => {
  if (!await abrirSom()) return;
  $("inicio").hidden = true; $("teste").hidden = false; $("notas").textContent = ""; nTeste = 0; notas = []; rodarTeste();
};
$("ouvi").onclick = () => { guarda.por("metodo", nTeste); $("teste").hidden = true; $("conversa").hidden = false; recado(""); fase("Som acertado. Segure e fale"); };
$("naoOuvi").onclick = () => {
  if (++nTeste < METODOS.length) return rodarTeste();
  metodo = METODOS[0]; guarda.tirar("metodo"); $("respostas").hidden = true;
  $("passo").textContent = "Nenhuma forma funcionou. Tire uma foto desta tela e mande para a Eva."; $("notas").textContent = notas.join("\n");
};
$("sairTeste").onclick = () => { calar(); $("teste").hidden = true; inicio(); };
$("apagar").onclick = () => { guarda.tirar("chave"); chave = ""; inicio("Chave apagada deste celular."); };
$("ajustes").onclick = () => inicio();
$("repetir").onclick = async () => { if (!ultima || atual) return; recado(""); try { await tocar(comFolga(ultima), null); } catch (e) { if (e.name !== "AbortError") recado("O iPhone não deixou o som sair. Feche o Tradutor e abra de novo."); } };
for (const i of [0, 1]) {
  const b = $("fala" + i);
  b.onpointerdown = (e) => { if (e.button || (atual && !atual.solta)) return; e.preventDefault(); b.setPointerCapture(e.pointerId); comecarFala(i); };
  b.onpointerup = b.onpointercancel = () => { if (atual?.lado === i) soltarFala(); };
  b.oncontextmenu = (e) => e.preventDefault();
  $("lingua" + i).onchange = (e) => { encerrar(atual); calar(); ultima = null; lingua[i] = +e.target.value; guarda.por("lingua" + i, LINGUAS[lingua[i]][0]); desenharLinguas(); escrever({ original: "", traducao: "" }); $("repetir").hidden = true; recado(""); fase("Segure, fale e solte"); };
}
document.addEventListener("visibilitychange", () => { if (document.hidden) { encerrar(atual); calar(); fase("Segure, fale e solte"); } });
desenharLinguas(); inicio();
