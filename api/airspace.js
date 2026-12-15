// GET /api/airspace — surface controlled-airspace overlay for the map.
//
// Source: openAIP daily Canada airspace export (anonymous, no API key):
//   https://storage.openaip.net/openaip-system-exports/ca_asp.geojson
// Licence: CC BY-NC 4.0. openAIP's terms expressly allow shipping its data
// with paid/commercial applications as long as the data itself is not
// exclusively sold (https://www.openaip.net/legal). We do not sell the
// data; attribution is shown on the map whenever the layer is on.
// openAIP data is community-maintained and NOT certified — the UI labels
// it "not for navigation" and points pilots to NAV Drone.
//
// Why not NAV CANADA / NRC directly? NAV CANADA electronic aeronautical
// data is sold under commercial licence (authorized distributors only);
// the NRC Drone Site Selection Tool FAQ states its NAV CANADA-derived
// shapes may not be redistributed. CanAirspace (OpenAIR from the DAH) is
// unofficial, has no explicit licence, and lags the 56-day DAH cycle.
//
// This endpoint fetches the ~7.8 MB export server-side, keeps only
// airspace relevant at drone altitudes (surface-based Class C/D/E
// control zones + restricted/prohibited areas), strips properties, and
// rounds coordinates. Response is CDN-cached for a day (export is daily).
const SOURCE =
  "https://storage.openaip.net/openaip-system-exports/ca_asp.geojson";

// openAIP codes: icaoClass 0=A,1=B,2=C,3=D,4=E,5=F,6=G,8=unclassified.
// type 1=restricted, 2=danger, 3=prohibited, 4=CTR (control zone).
const CLASS_LETTER = { 0: "A", 1: "B", 2: "C", 3: "D", 4: "E", 5: "F", 6: "G" };

function limitText(lim) {
  if (!lim || typeof lim.value !== "number") return null;
  // unit: 0=metres, 1=feet, 6=flight level.
  // referenceDatum: 0=GND, 1=MSL, 2=STD.
  if (lim.value === 0) return "SFC";
  const datum = lim.referenceDatum === 0 ? "AGL" : lim.referenceDatum === 1 ? "MSL" : "";
  if (lim.unit === 6) return `FL${lim.value}`;
  if (lim.unit === 0) return `${Math.round(lim.value * 3.28084)} ft ${datum}`.trim();
  return `${lim.value} ft ${datum}`.trim();
}

// True when the floor is at/near the surface, i.e. the airspace can
// affect a drone at or below 400 ft AGL. MSL floors above 0 are excluded
// (unknown AGL) except control zones, which start at the surface.
function surfaceBased(props) {
  if (props.type === 4) return true; // CTR
  const lim = props.lowerLimit;
  if (!lim || typeof lim.value !== "number") return false;
  if (lim.value === 0) return true;
  if (lim.referenceDatum !== 0) return false; // not GND-referenced
  if (lim.unit === 1) return lim.value <= 400; // feet AGL
  if (lim.unit === 0) return lim.value <= 122; // metres AGL (~400 ft)
  return false;
}

function relevant(props) {
  if (!surfaceBased(props)) return false;
  if ([2, 3, 4].includes(props.icaoClass)) return true; // Class C/D/E
  if (props.type === 4) return true; // control zone, any class coding
  if ([1, 3].includes(props.type)) return true; // restricted / prohibited
  return false;
}

function roundCoords(coords) {
  if (typeof coords[0] === "number") {
    return [Math.round(coords[0] * 1e5) / 1e5, Math.round(coords[1] * 1e5) / 1e5];
  }
  return coords.map(roundCoords);
}

export default async function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ error: "method" });
  try {
    const upstream = await fetch(SOURCE, {
      headers: { "user-agent": "DroneMapCanada/1.0 (+https://dronemapcanada.ca)" },
    });
    if (!upstream.ok) throw new Error(`upstream ${upstream.status}`);
    const data = await upstream.json();
    const features = [];
    for (const f of data.features || []) {
      const p = f.properties || {};
      if (!f.geometry || !relevant(p)) continue;
      features.push({
        type: "Feature",
        geometry: { type: f.geometry.type, coordinates: roundCoords(f.geometry.coordinates) },
        properties: {
          name: p.name || "Airspace",
          class: CLASS_LETTER[p.icaoClass] || null,
          kind: p.type === 4 ? "Control zone"
            : p.type === 1 ? "Restricted"
            : p.type === 3 ? "Prohibited"
            : "Controlled airspace",
          floor: limitText(p.lowerLimit) || "SFC",
          ceiling: limitText(p.upperLimit),
        },
      });
    }
    res.setHeader("Cache-Control", "public, s-maxage=86400, stale-while-revalidate=604800");
    return res.status(200).json({
      type: "FeatureCollection",
      features,
      source: "openAIP (CC BY-NC 4.0), community data — not for navigation",
      count: features.length,
    });
  } catch (err) {
    console.error("airspace fetch failed", err);
    return res.status(502).json({ error: "airspace_unavailable" });
  }
}
