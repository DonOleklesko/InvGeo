// STREFY PRACY (przemysłowe, biurowe, handlowe) i PROPOZYCJE PARK & RIDE
import * as turf from "@turf/turf";
import { MIASTO_CENTRUM } from "../data/queries.js";
import { stanGodziny } from "./traffic.js";

const LAT0 = MIASTO_CENTRUM[0];
const KX = 111320 * Math.cos((LAT0 * Math.PI) / 180);
const KY = 110540;
const xy = ([lon, lat]) => [lon * KX, lat * KY];
const odl = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const CENTRUM = xy([MIASTO_CENTRUM[1], MIASTO_CENTRUM[0]]);

function przystankiZLiniami(stops) {
  return (stops?.features || [])
    .filter((f) => f.properties.linie?.length)
    .map((f) => ({ f, p: xy(f.geometry.coordinates), n: f.properties.linie.length }));
}

// Parkingi przy wjazdach do miasta, z dobrą komunikacją → kandydaci na Park & Ride
export function proponujParkRide(data) {
  const parkingi = data.parkings?.features;
  const miasto = data.boundary?.features?.[0];
  if (!parkingi?.length || !miasto) return [];
  const przyst = przystankiZLiniami(data.stops);
  if (!przyst.length) return [];
  const granica = turf.polygonToLine(miasto);
  const linieGranicy = granica.type === "FeatureCollection" ? granica.features : [granica];

  const kandydaci = [];
  for (const f of parkingi) {
    const p = xy(f.geometry.coordinates);
    const dC = odl(p, CENTRUM);
    if (dC < 2500) continue; // w centrum P&R nie ma sensu
    const pojemnosc = +f.properties.capacity || 0;
    if (pojemnosc && pojemnosc < 20) continue;
    let linie = new Set();
    let najblizszy = null;
    for (const s of przyst) {
      const d = odl(p, s.p);
      if (d < 300) {
        s.f.properties.linie.forEach((l) => linie.add(l));
        if (!najblizszy || d < najblizszy.d) najblizszy = { d, nazwa: s.f.properties.name };
      }
    }
    if (linie.size < 2) continue;
    const dG = Math.min(...linieGranicy.map((l) => turf.pointToLineDistance(f, l, { units: "meters" })));
    if (dG > 3000) continue; // P&R ma przechwytywać auta przy wjeździe
    const tram = [...linie].some((l) => l.startsWith("tram:"));
    const ocena = linie.size + (tram ? 4 : 0) + Math.min(6, pojemnosc / 50) + (3000 - dG) / 1000;
    kandydaci.push({ f, p, linie: linie.size, tram, ocena, dG, dC, najblizszy, pojemnosc });
  }
  kandydaci.sort((a, b) => b.ocena - a.ocena);
  const wybrane = [];
  for (const k of kandydaci) {
    if (wybrane.length >= 5) break;
    if (wybrane.some((w) => odl(w.p, k.p) < 1500)) continue;
    wybrane.push(k);
  }
  return wybrane.map((k) => ({
    id: `pr-${k.f.properties.id}`,
    rodzaj: "parkride",
    nazwa: `Park & Ride: ${k.f.properties.name || k.najblizszy?.nazwa || "parking przy wjeździe"}`,
    geometry: turf.point(k.f.geometry.coordinates),
    dlugosc: 0,
    most: false,
    powod: `${k.linie} linii w 300 m${k.tram ? " (w tym tramwaj)" : ""}, ${(k.dG / 1000).toFixed(1)} km od granicy miasta, ${(k.dC / 1000).toFixed(1)} km do centrum${k.pojemnosc ? `, ${k.pojemnosc} miejsc` : ""}.`,
    parking: k.f,
  }));
}

// Analiza stref pracy: dostęp do komunikacji i obciążenie dróg dojazdowych
export function analizaStref(data, ruch) {
  const strefy = data.zones?.features;
  if (!strefy?.length) return [];
  const przyst = przystankiZLiniami(data.stops);
  const stan = ruch ? stanGodziny(ruch, ruch.szczyt) : null;

  // łączymy sąsiednie małe strefy tego samego rodzaju w obszary (siatka 600 m)
  const grupy = new Map();
  for (const f of strefy) {
    let c, ha;
    try {
      c = turf.centroid(f).geometry.coordinates;
      ha = turf.area(f) / 1e4;
    } catch {
      continue;
    }
    const p = xy(c);
    const k = `${f.properties.rodzaj}:${Math.floor(p[0] / 600)}:${Math.floor(p[1] / 600)}`;
    const g = grupy.get(k) || { rodzaj: f.properties.rodzaj, ha: 0, sx: 0, sy: 0, nazwy: new Set(), wsp: [] };
    g.ha += ha;
    g.sx += p[0] * ha;
    g.sy += p[1] * ha;
    g.wsp.push([c, ha]);
    if (f.properties.name) g.nazwy.add(f.properties.name);
    grupy.set(k, g);
  }

  const wynik = [];
  for (const g of grupy.values()) {
    if (g.ha < 3) continue;
    const p = [g.sx / g.ha, g.sy / g.ha];
    const lon = p[0] / KX;
    const lat = p[1] / KY;
    let linie = new Set();
    let dPrzyst = Infinity;
    let wezel = null; // najbliższy przystanek z co najmniej 3 liniami (do dowozu)
    for (const s of przyst) {
      const d = odl(p, s.p);
      dPrzyst = Math.min(dPrzyst, d);
      if (d < 500) s.f.properties.linie.forEach((l) => linie.add(l));
      if (s.n >= 3 && (!wezel || d < wezel.d)) wezel = { d, f: s.f };
    }
    let vc = null;
    if (stan) {
      let suma = 0;
      let waga = 0;
      ruch.lista.forEach(({ o }, i) => {
        const d = odl(p, o.mid);
        if (d < 800) {
          suma += stan.vc[i] * o.dl;
          waga += o.dl;
        }
      });
      vc = waga ? suma / waga : null;
    }
    const problemy = [];
    if (dPrzyst > 500) problemy.push("brak przystanku w 500 m");
    else if (linie.size < 2) problemy.push("tylko 1 linia");
    if (vc != null && vc > 0.85) problemy.push("zatłoczone drogi dojazdowe");
    wynik.push({
      id: `strefa-${Math.round(p[0])}-${Math.round(p[1])}`,
      rodzaj: g.rodzaj,
      nazwa: [...g.nazwy].slice(0, 2).join(", ") || nazwaRodzaju(g.rodzaj),
      ha: g.ha,
      srodek: [lon, lat],
      linie: linie.size,
      dPrzyst,
      vc,
      problemy,
      wezel: wezel && wezel.d > 500 ? wezel.f : null,
    });
  }
  return wynik.sort((a, b) => b.problemy.length - a.problemy.length || b.ha - a.ha).slice(0, 15);
}

export const nazwaRodzaju = (r) => ({ przemyslowa: "Strefa przemysłowa", biurowa: "Biura", handlowa: "Strefa handlowo-usługowa" })[r] || r;
