// Lógica pura del "turno en vivo": sin Firebase ni React, así se puede probar
// con `node --test src/turnoVivo.test.js`. Todos los tiempos son ms epoch.

const MIN = 60000;

// Firebase no admite . # $ [ ] / en las claves.
export function claveMaquina(nombre) {
  return String(nombre).replace(/[.#$\[\]/]/g, "_");
}

// Mañana 06:00–14:30, Tarde 14:30–23:00, Noche 23:00–06:00.
export function turnoPorHora(fecha) {
  const min = fecha.getHours() * 60 + fecha.getMinutes();
  if (min >= 6 * 60 && min < 14 * 60 + 30) return "Mañana";
  if (min >= 14 * 60 + 30 && min < 23 * 60) return "Tarde";
  return "Noche";
}

const listaParadas = (t) => {
  const p = t?.paradas;
  if (!p) return [];
  return Array.isArray(p) ? p : Object.values(p);
};
const paradaAbierta = (t) => {
  const ps = listaParadas(t);
  const ult = ps[ps.length - 1];
  return ult && ult.fin == null ? ult : null;
};

// Firebase descarta arrays vacíos y campos nulos: acá se repone la forma completa.
export function normalizarTurno(raw) {
  if (!raw) return null;
  return { ...raw, paradas: listaParadas(raw) };
}

export function crearTurno({ maquina, operario, turno, ahora }) {
  return { maquina, operario, turno, estado: "produciendo", inicio: ahora, paradas: [] };
}

export function abrirParada(t, motivo, ahora) {
  if (paradaAbierta(t)) return t; // doble toque: no abre otra
  return { ...t, estado: "parada", paradas: [...listaParadas(t), { motivo, inicio: ahora }] };
}

export function cerrarParada(t, ahora) {
  if (!paradaAbierta(t)) return t;
  const ps = listaParadas(t).map((p, i, arr) => (i === arr.length - 1 ? { ...p, fin: ahora } : p));
  return { ...t, estado: "produciendo", paradas: ps };
}

export function cerrarTurno(t, ahora) {
  const t2 = cerrarParada(t, ahora);
  return { ...t2, estado: "cerrado", cerradoAt: ahora };
}

export function minutosParada(paradas, ahora) {
  const ms = (paradas || []).reduce((a, p) => a + Math.max(0, (p.fin ?? ahora) - p.inicio), 0);
  return ms / MIN;
}

export function paradasPorMotivo(paradas, ahora) {
  const porMotivo = new Map();
  (paradas || []).forEach(p => {
    const ms = Math.max(0, (p.fin ?? ahora) - p.inicio);
    porMotivo.set(p.motivo, (porMotivo.get(p.motivo) || 0) + ms);
  });
  return [...porMotivo.entries()]
    .map(([motivo, ms]) => ({ motivo, minutos: Math.round(ms / MIN) }))
    .filter(x => x.minutos > 0);
}

// sin_turno | produciendo | parada | sin_cerrar (nadie finalizó el turno)
export function estadoMaquina(t, ahora, duracionTurnoMin) {
  if (!t || t.estado === "cerrado") return "sin_turno";
  if (ahora - t.inicio > (duracionTurnoMin + 60) * MIN) return "sin_cerrar";
  return t.estado === "parada" ? "parada" : "produciendo";
}

const aMs = (iso) => Date.parse(iso);
const filasDe = (r) => (Array.isArray(r.filas) ? r.filas : r.filas ? Object.values(r.filas) : []);

// Cada fila de una planilla de Calidad es una pieza. Las de izquierda y derecha
// (dos planillas a la vez) cuentan por separado.
export function contarPiezasTurno(calidadRegistros, { maquina, inicio }) {
  const porPieza = {};
  let total = 0;
  (calidadRegistros || []).forEach(r => {
    if (r.maquina !== maquina) return;
    filasDe(r).forEach(f => {
      const ts = aMs(f.at || r.createdAt);
      if (isNaN(ts) || ts < inicio) return;
      const cod = r.piezaCodigo || "Sin especificar";
      porPieza[cod] = (porPieza[cod] || 0) + 1;
      total++;
    });
  });
  return { total, porPieza };
}

export function contarDescartes(descartes, { maquina, inicio }) {
  return (descartes || []).filter(d => d.maquina === maquina && aMs(d.createdAt) >= inicio).length;
}

// "F09-245", "f09245" y "F09 245" son la misma pieza: en Calidad el código se guarda
// en mayúsculas y en Config → Piezas tal cual se escribió.
const normCodigo = (s) => String(s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

export function calcularOEEVivo({ inicio, ahora, paradas, porPieza, piezasCfg, maquina, descartes }) {
  const planificadoMin = Math.max(0, (ahora - inicio) / MIN);
  const paradaMin = minutosParada(paradas, ahora);
  const disponibleMin = Math.max(0, planificadoMin - paradaMin);
  const disponibilidad = planificadoMin > 0 ? disponibleMin / planificadoMin : 0;

  let piezas = 0, tiempoIdealSeg = 0;
  const sinCiclo = [];
  Object.entries(porPieza || {}).forEach(([codigo, n]) => {
    piezas += n;
    const cfg = (piezasCfg || []).find(pz => pz.maquina === maquina && normCodigo(pz.numero) === normCodigo(codigo));
    const ciclo = cfg?.tiempoCiclo ? parseFloat(cfg.tiempoCiclo) : 0;
    if (!ciclo) sinCiclo.push(codigo);
    tiempoIdealSeg += n * ciclo;
  });

  const sinDatosDeCiclo = tiempoIdealSeg === 0 && piezas > 0;
  const tiempoIdealMin = tiempoIdealSeg / 60;
  const rendimiento = disponibleMin > 0 ? Math.min(tiempoIdealMin / disponibleMin, 1) : 0;
  const calidad = piezas > 0 ? Math.max(0, piezas - (descartes || 0)) / piezas : 0;
  const oee = piezas > 0 && !sinDatosDeCiclo ? disponibilidad * rendimiento * calidad : null;

  return {
    planificadoMin, paradaMin, disponibleMin, disponibilidad, rendimiento, calidad, oee,
    piezas, sinDatosDeCiclo, sinCiclo,
    realPorPiezaSeg: piezas > 0 ? (disponibleMin * 60) / piezas : null,
    teoricoPorPiezaSeg: piezas > 0 && tiempoIdealSeg > 0 ? tiempoIdealSeg / piezas : null,
  };
}

export function fmtDuracion(ms) {
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / MIN);
  if (h >= 1) return `${h} h ${m} min`;
  const s = Math.floor((ms % MIN) / 1000);
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

// Quien toca "Iniciar" unos minutos antes del horario sigue siendo de ese turno:
// hasta 30 min antes cuenta como el turno que arranca.
export function turnoParaInicio(fecha) {
  return turnoPorHora(new Date(fecha.getTime() + 30 * MIN));
}

// Mezcla las paradas del turno en vivo con lo que el operador ya tipeó en la
// planilla: lo tipeado se respeta, lo vacío se completa y los motivos que ya no
// están en la lista se agregan como filas extra.
export function fusionarParadas(actuales, motivos, desdeTurno) {
  const previas = actuales || [];
  const base = motivos.map(m => {
    const prev = previas.find(a => a.motivo === m);
    return { motivo: m, minutos: prev?.minutos ?? "" };
  });
  previas.forEach(a => { if (!motivos.includes(a.motivo)) base.push({ ...a }); });
  (desdeTurno || []).forEach(p => {
    const i = base.findIndex(b => b.motivo === p.motivo);
    if (i < 0) base.push({ motivo: p.motivo, minutos: String(p.minutos) });
    else if (base[i].minutos === "" || base[i].minutos == null) base[i] = { ...base[i], minutos: String(p.minutos) };
  });
  return base;
}
