// Self-check for the in-app voice. Kokoro gives the same audio for the same sentence on every correct
// device, so a test sentence is compared with a fingerprint recorded on a PC (processor, full precision):
// loudness and zero-crossing rate per 20 ms. Some mobile graphics chips (e.g. Adreno 6xx) compute the
// model wrongly and produce static and whistles; this catches that before the voice is used.
// On the reference PC (loudness / zero crossings): graphics chip 1.000 / 1.000, processor 8-bit 0.998 / 0.996
// (pass); graphics chip half precision 0 / 0 (silence), simulated static 0.999 / 0.068, simulated whistle
// 1.0 / 0.364, the sentence 30% too long 0.302 / -0.018 (fail).

export const CHECK_TEXT = 'This is a reading test.';
export const CHECK_VOICE = 'bm_george';

const REF = {
  len: 54000,
  rms: [0,0,0,0,0,0,0,0,0,0,0,0,0.0058,0.0861,0.1772,0.1891,0.1648,0.1414,0.1104,0.0778,0.0501,0.0359,0.027,0.0107,0.0043,0.0024,0.0211,0.0899,0.1417,0.1514,0.1273,0.1026,0.0917,0.0944,0.1306,0.1462,0.1312,0.1231,0.1233,0.1233,0.1234,0.1286,0.1191,0.1289,0.1266,0.147,0.1523,0.1229,0.1042,0.0971,0.0943,0.109,0.0871,0.0852,0.1187,0.1331,0.1128,0.1062,0.1,0.1041,0.0985,0.1005,0.0989,0.0906,0.0473,0.0233,0.0334,0.0251,0.0965,0.202,0.1737,0.1293,0.113,0.0915,0.0782,0.0661,0.0536,0.0514,0.0346,0.0356,0.0367,0.0328,0.0151,0.0003,0.0047,0.0155,0.0128,0.0077,0.0033,0.0023,0.0011,0.0002,0.0001,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0],
  zcr: [0.556,0.369,0.365,0.352,0.473,0.444,0.433,0.417,0.429,0.323,0.315,0.3,0.11,0.013,0.031,0.075,0.052,0.04,0.09,0.265,0.504,0.481,0.392,0.104,0.058,0.196,0.073,0.079,0.042,0.04,0.015,0.04,0.108,0.133,0.027,0.037,0.046,0.029,0.021,0.017,0.01,0.01,0.01,0.01,0.013,0.015,0.015,0.015,0.031,0.019,0.023,0.025,0.013,0.013,0.029,0.021,0.021,0.025,0.04,0.037,0.023,0.01,0.01,0.01,0.008,0.098,0.44,0.169,0.067,0.017,0.017,0.058,0.056,0.046,0.05,0.035,0.017,0.09,0.369,0.465,0.425,0.463,0.421,0.302,0.313,0.367,0.25,0.11,0.048,0.006,0.006,0.09,0.113,0.225,0.306,0.3,0.248,0.304,0.263,0.237,0.283,0.287,0.308,0.338,0.41,0.487,0.448,0.342,0.438,0.465,0.375,0.527],
};

function features(pcm) {
  const F = 480, n = Math.floor(pcm.length / F), rms = [], zcr = [];
  for (let i = 0; i < n; i++) {
    let s = 0, z = 0;
    for (let k = i * F; k < (i + 1) * F; k++) {
      const v = Number.isFinite(pcm[k]) ? pcm[k] : 0;
      s += v * v;
      if (k > i * F && (v >= 0) !== (pcm[k - 1] >= 0)) z++;
    }
    rms.push(Math.sqrt(s / F));
    zcr.push(z / F);
  }
  return { rms, zcr };
}

function corr(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 3) return 0;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let sab = 0, sa = 0, sb = 0;
  for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; sab += x * y; sa += x * x; sb += y * y; }
  return sa && sb ? sab / Math.sqrt(sa * sb) : 0;
}

// -> {ok, rms, zcr, len} (correlations with the reference, length ratio)
export function checkAudio(pcm) {
  const f = features(pcm);
  const lenRatio = pcm.length / REF.len;
  // Zero crossings only where the reference is audible: in near-silence they are just rounding noise.
  const idx = REF.rms.map((v, i) => (v > 0.01 && i < f.zcr.length ? i : -1)).filter((i) => i >= 0);
  const rmsC = corr(f.rms, REF.rms);
  const zcrC = corr(idx.map((i) => f.zcr[i]), idx.map((i) => REF.zcr[i]));
  const ok = lenRatio > 0.9 && lenRatio < 1.1 && rmsC > 0.9 && zcrC > 0.85;
  return { ok, rms: Math.round(rmsC * 1000) / 1000, zcr: Math.round(zcrC * 1000) / 1000, len: Math.round(lenRatio * 1000) / 1000 };
}
