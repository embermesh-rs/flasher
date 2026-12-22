// The MeshCore community's suggested radio settings, copied from the firmware
// (embermesh em-ui/src/presets.rs, `PRESETS`, 25 entries, in its order). Each value is in the form
// `set radio` takes: MHz, kHz, spreading factor, coding rate.
export const PRESETS: readonly (readonly [name: string, radio: string])[] = [
  ["Australia", "915.800,250,10,5"],
  ["Australia (Narrow)", "916.575,62.5,7,7"],
  ["Australia (Mid)", "915.075,125,9,5"],
  ["Australia: SA, WA", "923.125,62.5,8,8"],
  ["Australia: QLD", "923.125,62.5,8,5"],
  ["Brazil", "923.125,62.5,8,8"],
  ["Canada", "910.525,62.5,7,5"],
  ["Costa Rica", "910.525,125,11,5"],
  ["EU/UK (Narrow)", "869.618,62.5,8,8"],
  ["Czech Republic (Narrow)", "869.432,62.5,7,5"],
  ["EU 433MHz (Long Range)", "433.650,250,11,5"],
  ["EU 433MHz (Narrow)", "433.650,62.5,8,8"],
  ["Hungary", "869.618,62.5,7,5"],
  ["Netherlands", "869.618,62.5,7,5"],
  ["Netherlands (Limburg)", "869.618,62.5,8,8"],
  ["New Zealand (Narrow)", "917.375,62.5,7,5"],
  ["New Zealand (Gisborne)", "917.375,250,11,5"],
  ["Portugal 433", "433.375,62.5,9,6"],
  ["Portugal 868", "869.618,62.5,7,6"],
  ["Slovakia", "869.618,62.5,7,5"],
  ["Switzerland", "869.618,62.5,8,8"],
  ["Thailand", "921.000,62.5,7,5"],
  ["USA", "910.525,62.5,7,5"],
  ["USA - Southern California", "927.875,62.5,7,5"],
  ["Vietnam (Narrow)", "920.250,62.5,8,5"],
];

/** `910.525 MHz, 62.5 kHz, SF7, CR5` */
export function radioText(radio: string): string {
  const [f, bw, sf, cr] = radio.split(",");
  return `${f ?? ""} MHz, ${bw ?? ""} kHz, SF${sf ?? ""}, CR${cr ?? ""}`;
}

/** The presets with exactly these settings: several regions can share them (`Canada / USA`). */
export function presetNames(radio: string): string | null {
  const names = PRESETS.filter(([, r]) => r === radio).map(([n]) => n);
  return names.length === 0 ? null : names.join(" / ");
}
