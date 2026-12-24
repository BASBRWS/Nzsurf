// Zonshoogte (benadering, ±0,5°): genoeg om te weten of een webcambeeld licht genoeg is.

const RAD = Math.PI / 180;

/** Hoogte van de zon boven de horizon in graden, op tijdstip `at` (ms) en plek lat/lng. */
export function sunAltitudeDeg(lat: number, lng: number, at: number): number {
  const d = at / 86400000 - 10957.5; // dagen sinds 2000-01-01 12:00 UTC
  const g = (357.529 + 0.98560028 * d) * RAD; // gemiddelde anomalie
  const q = 280.459 + 0.98564736 * d; // gemiddelde lengte
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * RAD; // ecliptische lengte
  const e = (23.439 - 0.00000036 * d) * RAD;
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const gmst = ((18.697374558 + 24.06570982441908 * d) % 24 + 24) % 24; // uren
  const ha = (gmst * 15 + lng) * RAD - ra; // uurhoek
  const alt = Math.asin(Math.sin(lat * RAD) * Math.sin(dec) + Math.cos(lat * RAD) * Math.cos(dec) * Math.cos(ha));
  return alt / RAD;
}

/** Licht genoeg voor een webcamschatting: zon minstens `minDeg` boven de horizon. */
export function isDaylight(lat: number, lng: number, at = Date.now(), minDeg = 4): boolean {
  return sunAltitudeDeg(lat, lng, at) >= minDeg;
}
