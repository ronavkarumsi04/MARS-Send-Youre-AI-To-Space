export type IntroScene = {
  draw(seconds: number, dissolve?: number): boolean;
  dispose(): void;
};

export const INTRO_DISSOLVE_AT = 4.86;
export const INTRO_TRANSITION_MS = 800;
export const INTRO_STATIC_FRAME = 3.9;

const W = 640,
  H = 400,
  SW = 480,
  SH = 300,
  DW = 1040,
  DH = 650,
  COLS = 208,
  ROWS = 81;
const TAU = Math.PI * 2;
const RAMP =
  " .'`^,:;~-_+<>i!lI?/\\|()1{}[]rcvunxzjftLCJUYXZO0Qmwpbdkhao*#MW&8%B@$";
const PALETTE = [
  [175, 128, 155],
  [255, 143, 77],
  [255, 242, 192],
  [155, 255, 174],
];
const SHADES = 7,
  PITCH_X = 6,
  PITCH_Y = 10;
type Paint = string | CanvasGradient;
type Point = readonly [number, number, ...number[]];
type Stop = [number, string];

const clamp = (n: number) => Math.max(0, Math.min(1, n));
const ease = (n: number) => {
  const t = clamp(n);
  return t * t * (3 - 2 * t);
};
const out = (n: number) => 1 - (1 - clamp(n)) ** 3;
const font = (size: number) => `${size}px "Commit Mono", monospace`;
const hash = (n: number) => {
  n = Math.imul(n + 1271, 0x45d9f3b);
  n = Math.imul(n ^ (n >>> 16), 0x45d9f3b);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
};
const armed = (t: number) => ({
  stamp: out((t - 4.02) * 7),
  settle: ease((t - 5.03) / 0.48),
});
const cells = Array.from({ length: COLS * ROWS }, (_, i) => {
  const x = i % COLS,
    y = Math.floor(i / COLS),
    u = (x + 0.5) / COLS,
    v = (y + 0.5) / ROWS;
  const j = (Math.floor(v * SH) * SW + Math.floor(u * SW)) * 4;
  const edge = Math.max(0, Math.hypot(u - 0.5, (v - 0.5) * 0.82) - 0.21);
  return [
    j,
    x * 5 - 0.5,
    Math.round((y * DH) / ROWS) - 0.8,
    1.5 - edge * 0.38,
    (hash(i + 14) - 0.5) * 0.065,
  ] as const;
});
const luminance = Array.from(
  { length: 256 },
  (_, i) => Math.max(0, i / 255 - 0.055) ** 0.84,
);

export function createIntroScene(
  canvas: HTMLCanvasElement,
): IntroScene | undefined {
  const doc = canvas.ownerDocument;
  const output = canvas.getContext("2d", { alpha: false });
  const src = doc.createElement("canvas");
  src.width = SW;
  src.height = SH;
  const source = src.getContext("2d", {
    alpha: false,
    willReadFrequently: true,
  });
  const atlas = doc.createElement("canvas");
  atlas.width = PITCH_X * RAMP.length;
  atlas.height = PITCH_Y * PALETTE.length * SHADES;
  const glyph = atlas.getContext("2d");
  if (!output || !source || !glyph) return;
  const ctx = output,
    g = source;
  const paintAtlas = () => {
    glyph.clearRect(0, 0, atlas.width, atlas.height);
    glyph.font = font(8.65);
    glyph.textBaseline = "middle";
    glyph.textAlign = "center";
    for (const [hue, color] of PALETTE.entries())
      for (let s = 0; s < SHADES; s++) {
        const q = 0.3 + (0.7 * s) / (SHADES - 1);
        glyph.fillStyle = `rgb(${color.map((x) => Math.round(x * q)).join(",")})`;
        for (let k = 1; k < RAMP.length; k++)
          glyph.fillText(
            RAMP.charAt(k),
            k * PITCH_X + PITCH_X / 2,
            (hue * SHADES + s) * PITCH_Y + PITCH_Y / 2 + 0.4,
          );
      }
  };
  paintAtlas();
  void doc.fonts.load(font(12)).then(
    () => {
      if (atlas.width) paintAtlas();
    },
    () => {},
  );
  function rect(x: number, y: number, w: number, h: number, color: Paint) {
    g.fillStyle = color;
    g.fillRect(x, y, w, h);
  }
  function linear(x: number, y: number, x1: number, y1: number, stops: Stop[]) {
    const p = g.createLinearGradient(x, y, x1, y1);
    for (const [offset, color] of stops) p.addColorStop(offset, color);
    return p;
  }
  function grad(x: number, y: number, r: number, stops: Stop[]) {
    const p = g.createRadialGradient(x, y, 0, x, y, r);
    for (const [offset, color] of stops) p.addColorStop(offset, color);
    return p;
  }
  function oval(x: number, y: number, rx: number, ry: number, color: Paint) {
    g.fillStyle = color;
    g.beginPath();
    g.ellipse(x, y, rx, ry, 0, 0, TAU);
    g.fill();
  }
  function path(color: Paint | null, pts: Point[], stroke?: string, width = 1) {
    g.beginPath();
    for (const [i, [x, y]] of pts.entries()) {
      if (i) g.lineTo(x, y);
      else g.moveTo(x, y);
    }
    if (color) {
      g.closePath();
      g.fillStyle = color;
      g.fill();
    }
    if (stroke) {
      g.strokeStyle = stroke;
      g.lineWidth = width;
      g.stroke();
    }
  }
  function smog(
    x: number,
    y: number,
    rx: number,
    ry: number,
    col: string,
    a: number,
  ) {
    g.save();
    g.translate(x, y);
    g.scale(1, ry / rx);
    g.globalAlpha = a;
    oval(
      0,
      0,
      rx,
      rx,
      grad(0, 0, rx, [
        [0, col],
        [0.39, col],
        [1, "transparent"],
      ]),
    );
    g.restore();
  }
  function label(s: string, x: number, y: number, px: number, color: string) {
    g.font = font(px);
    g.textAlign = "left";
    g.textBaseline = "middle";
    g.fillStyle = color;
    g.fillText(s, x, y);
  }
  const lines = [
    "[0001]  INIT    MARS/OS v0.72",
    "[0004]  MOUNT   /dev/flight  OK",
    "[0008]  LINK    NAV BUS 07   OK",
    "[0012]  VERIFY  INERTIAL     OK",
    "[0017]  CRC     0x30F18C     OK",
    "[0023]  LOCATE  AI PAYLOAD   OK",
    "[0024]  ARM     SEQ 0xFF",
    "[0030]  FLIGHT  CLEAR",
  ];
  function phosphorOrb(x: number, y: number, r: number, t: number) {
    const a = t * 1.12;
    smog(x, y, r * 1.35, r * 1.28, "#5be69b", 0.31);
    g.save();
    g.beginPath();
    g.arc(x, y, r + 3, 0, TAU);
    g.clip();
    const mesh = (u: number, v: number): [number, number, number] => {
      const ca = Math.cos(a),
        sa = Math.sin(a),
        xx = Math.cos(v) * Math.cos(u),
        yy = Math.sin(v),
        zz = Math.cos(v) * Math.sin(u);
      const X = xx * ca - zz * sa,
        Z = xx * sa + zz * ca;
      return [x + r * X, y + r * (yy * 0.94 - Z * 0.34), Z * 0.94 + yy * 0.34];
    };
    for (let k = 0; k < 14; k++) {
      let prev: ReturnType<typeof mesh> | undefined;
      for (let i = 0; i <= 68; i++) {
        const p = mesh((k * TAU) / 14, (i * TAU) / 68);
        if (prev && p[2] > 0.02 && prev[2] > 0.02)
          path(null, [prev, p], "#a6ffba", 0.7);
        prev = p;
      }
    }
    for (let k = -4; k <= 4; k++) {
      let prev: ReturnType<typeof mesh> | undefined;
      for (let i = 0; i <= 70; i++) {
        const p = mesh((i * TAU) / 70, k * 0.29);
        if (prev && p[2] > 0.02 && prev[2] > 0.02)
          path(null, [prev, p], "#77da93", 0.65);
        prev = p;
      }
    }
    g.restore();
    g.strokeStyle = "#8fffb4";
    g.lineWidth = 1;
    g.beginPath();
    g.arc(x, y, r, 0, TAU);
    g.stroke();
  }
  function radar(x: number, y: number, r: number, t: number) {
    const a = t * 2.7;
    for (let i = 1; i <= 3; i++) {
      g.strokeStyle = i === 3 ? "#82e59c" : "#3f916e";
      g.lineWidth = 0.74;
      g.beginPath();
      g.arc(x, y, (r * i) / 3, 0, TAU);
      g.stroke();
    }
    path(
      null,
      [
        [x - r, y],
        [x + r, y],
      ],
      "#44896a",
      0.7,
    );
    path(
      null,
      [
        [x, y - r],
        [x, y + r],
      ],
      "#44896a",
      0.7,
    );
    for (let j = 26; j >= 0; j--) {
      const z = a - j * 0.029;
      g.globalAlpha = 0.36 * (1 - j / 27);
      path(
        null,
        [
          [x, y],
          [x + Math.cos(z) * r, y + Math.sin(z) * r],
        ],
        "#abffae",
        j === 0 ? 1.65 : 1,
      );
    }
    for (let j = 0; j < 7; j++) {
      const z = hash(j + 87) * TAU,
        d = hash(j + 13) * r * 0.9,
        q = (a - z + TAU * 8) % TAU;
      g.globalAlpha = 0.14 + 0.9 * Math.exp(-q * 1.25);
      oval(x + Math.cos(z) * d, y + Math.sin(z) * d, 1.8, 1.8, "#ecffb6");
    }
    g.globalAlpha = 1;
  }
  function mission(t: number, { stamp, settle }: ReturnType<typeof armed>) {
    const power = ease((t - 0.11) / 0.68),
      pulse = Math.exp(-((t - 4.13) * (t - 4.13)) * 31);
    rect(
      0,
      0,
      W,
      H,
      linear(0, 0, 0, H, [
        [0, "#030508"],
        [1, "#160c10"],
      ]),
    );
    rect(
      0,
      0,
      W,
      H,
      grad(375, 178, 465, [
        [0, "#5b2c21"],
        [1, "transparent"],
      ]),
    );
    path(
      linear(0, 30, 0, 400, [
        [0, "#b98968"],
        [0.18, "#5d3230"],
        [0.45, "#261e29"],
        [1, "#4b2b2d"],
      ]),
      [
        [22, 37],
        [591, 17],
        [616, 359],
        [34, 379],
      ],
      "#e7af80",
      2,
    );
    path(
      linear(0, 45, 0, 360, [
        [0, "#190e16"],
        [0.52, "#35262b"],
        [1, "#a16646"],
      ]),
      [
        [37, 51],
        [565, 38],
        [584, 341],
        [53, 357],
      ],
      "#b87951",
      2,
    );
    for (let i = 0; i < 18; i++)
      rect(64 + i * 10, 359 - i * 0.34, 6, 2, i % 2 ? "#38272c" : "#bd7250");
    g.save();
    g.translate(54, 63);
    g.transform(1, -0.024, 0.051, 1, 0, 0);
    g.beginPath();
    g.moveTo(20, 9);
    g.quadraticCurveTo(241, -11, 476, 9);
    g.quadraticCurveTo(509, 125, 479, 262);
    g.quadraticCurveTo(239, 287, 18, 267);
    g.quadraticCurveTo(-12, 139, 20, 9);
    g.closePath();
    g.fillStyle = "#041412";
    g.fill();
    g.strokeStyle = "#a08865";
    g.lineWidth = 2.6;
    g.stroke();
    g.clip();
    rect(
      0,
      0,
      496,
      278,
      grad(278, 135, 310, [
        [0, "#284b3c"],
        [0.64, "#142f27"],
        [1, "#070d13"],
      ]),
    );
    for (let k = 0; k < 280; k += 4) rect(0, k, 500, 1, "#1a2d25");
    for (let x = 288; x < 474; x += 12) rect(x, 42, 1, 80, "#416455");
    for (let y = 43; y < 122; y += 11) rect(285, y, 188, 1, "#416455");
    const pts: Point[] = [];
    for (let x = 290; x < 477; x += 2) {
      const p = x * 0.092 - t * 7,
        y =
          83 +
          Math.sin(t * 2 + x * 0.07) * 5 +
          Math.sin(p * 2.6) * Math.sin(p * 0.42) ** 14 * 29;
      pts.push([x, y]);
    }
    path(null, pts, "#5de18c", 4.1);
    path(null, pts, "#e5ffcf", 1.8);
    path(
      null,
      [
        [268, 40],
        [268, 248],
      ],
      "#6f9e75",
      1,
    );
    phosphorOrb(326, 182, 39, t);
    radar(428, 182, 38, t);
    label("SIG / 073", 287, 33, 9, "#bce7ac");
    label("MARS", 314, 230, 9, "#a5d398");
    label("NAV", 418, 230, 9, "#a5d398");
    for (let j = 0; j < 2; j++)
      for (let i = 0; i < 23; i++) {
        const a = 0.61 + Math.sin(t * 1.36 + j * 0.97) * 0.35;
        rect(
          286 + i * 7.8,
          239 + j * 9,
          5,
          3,
          i / 23 < a ? (i > 16 ? "#ffce9a" : "#9affaa") : "#2c4136",
        );
      }
    rect(0, (t * 111) % 278, 496, 4, "rgba(170,251,198,.23)");
    if (stamp > 0 && settle < 1) {
      g.save();
      g.translate(248, 166 - 21 * settle);
      g.rotate(-0.105);
      g.scale(1 + 0.23 * (1 - stamp), 1 + 0.23 * (1 - stamp));
      g.globalAlpha = stamp * (1 - settle);
      g.shadowBlur = 11;
      g.shadowColor = "#fe904f";
      rect(-229, -39, 458, 78, "#e17c48");
      g.shadowBlur = 0;
      rect(-225, -35, 450, 70, "#3d1c21");
      rect(-218, -28, 436, 56, "#ffb45d");
      rect(-216, -26, 432, 52, "#59232b");
      for (let i = 0; i < 14; i++) {
        const x = -208 + i * 32;
        path(
          null,
          [
            [x, -29],
            [x + 7, -35],
          ],
          "#ffdf95",
          1,
        );
      }
      g.restore();
    }
    if (settle > 0) {
      g.globalAlpha = settle;
      rect(272, 15, 190, 14, "#542d27");
      rect(272, 27, 190, 1, "#fb7b48");
      oval(283, 22, 2.6, 2.6, Math.sin(t * 11) > 0 ? "#ffe2a0" : "#fc875e");
      g.globalAlpha = 1;
    }
    rect(
      0,
      0,
      496,
      278,
      linear(0, 0, 270, 285, [
        [0, "rgba(214,245,202,.27)"],
        [0.24, "rgba(208,224,193,0)"],
        [0.59, "rgba(208,218,193,.06)"],
        [1, "rgba(0,0,0,.51)"],
      ]),
    );
    if (power < 1) {
      rect(0, 0, 496, 278, `rgba(2,5,9,${1 - power})`);
      smog(248, 136, 144, 5, "#b9ffc4", Math.sin(power * Math.PI) * 0.86);
    }
    if (pulse > 0.01) smog(273, 183, 275, 123, "#ff8d52", pulse * 0.31);
    g.restore();
    for (let i = 0; i < 5; i++) {
      oval(
        581 + i * 0.7,
        241 + i * 13,
        4,
        3,
        i === 3 ? "#ffb777" : i === 0 ? "#b7db93" : "#422829",
      );
    }
  }
  function drawText(t: number, { stamp, settle }: ReturnType<typeof armed>) {
    const overlay = stamp * (1 - settle);
    ctx.save();
    ctx.scale(DW / W, DH / H);
    ctx.translate(54, 63);
    ctx.transform(1, -0.024, 0.051, 1, 0, 0);
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.font = font(12);
    const typed = Math.floor(Math.max(0, t - 0.38) * 84);
    ctx.shadowColor = "#64ad79";
    ctx.shadowBlur = 5;
    let head = 0;
    for (const [j, s] of lines.entries()) {
      const length = Math.max(0, typed - head);
      ctx.globalAlpha =
        0.95 - (j >= 3 && j <= 5 ? overlay * 0.93 : overlay * 0.2);
      ctx.fillStyle = j < 6 ? "#d3ffb9" : "#ffedaa";
      if (length > 0)
        ctx.fillText(
          s.slice(0, length) +
            (length < s.length && Math.floor(t * 9) % 2 ? "█" : ""),
          23,
          54 + 26 * j,
        );
      head += s.length + 3;
    }
    if (settle > 0) {
      ctx.globalAlpha = settle;
      ctx.font = font(10);
      ctx.fillStyle = "#ffdda6";
      ctx.fillText("PAYLOAD / ARMED", 292, 22);
    }
    if (overlay > 0) {
      ctx.translate(248, 166 - 21 * settle);
      ctx.rotate(-0.105);
      ctx.scale(1 + 0.23 * (1 - stamp), 1 + 0.23 * (1 - stamp));
      ctx.textAlign = "center";
      ctx.globalAlpha = overlay;
      ctx.font = font(31);
      ctx.shadowColor = "#ff9155";
      ctx.shadowBlur = 10;
      ctx.fillStyle = "#fff4cc";
      ctx.fillText("PAYLOAD: AI — ARMED", 0, 2);
    }
    ctx.restore();
  }
  return {
    draw(seconds, dissolve = 0) {
      const cssWidth = canvas.clientWidth,
        cssHeight = canvas.clientHeight;
      if (!cssWidth || !cssHeight) return false;
      const dpr = Math.min(
        doc.defaultView?.devicePixelRatio ?? 1,
        2,
        1920 / cssWidth,
        1200 / cssHeight,
      );
      const width = Math.round(cssWidth * dpr),
        height = Math.round(cssHeight * dpr);
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = "#09080d";
      ctx.fillRect(0, 0, width, height);
      const t = Math.min(seconds, INTRO_DISSOLVE_AT) * 1.155;
      const status = armed(t);
      g.setTransform(SW / W, 0, 0, SH / H, 0, 0);
      mission(t, status);
      const scale = Math.min(width / DW, height / DH),
        shutdown = ease(dissolve / 0.84);
      ctx.setTransform(
        scale * (1 + 0.045 * dissolve),
        0,
        0,
        scale * (1 - 0.994 * shutdown),
        width / 2,
        height / 2,
      );
      ctx.translate(-DW / 2, -DH / 2);
      ctx.globalAlpha = 0.36;
      ctx.drawImage(src, 0, 0, DW, DH);
      ctx.globalAlpha = 1;
      const data = g.getImageData(0, 0, SW, SH).data;
      for (const [j, x, y, edge, dither] of cells) {
        const r = ((data[j] ?? 0) + (data[j + 4] ?? 0)) * 0.5,
          gn = ((data[j + 1] ?? 0) + (data[j + 5] ?? 0)) * 0.5,
          b = ((data[j + 2] ?? 0) + (data[j + 6] ?? 0)) * 0.5;
        const lum = 0.36 * r + 0.5 * gn + 0.14 * b;
        const weighted = clamp(
          (luminance[Math.round(lum)] ?? 0) * edge + dither,
        );
        const index = Math.floor(weighted * (RAMP.length - 1));
        if (index < 2) continue;
        const hue =
          gn > r * 1.11 && gn > b * 1.06
            ? 3
            : lum > 168.3 && gn > r * 0.73
              ? 2
              : r > b * 1.38 && r > gn * 1.09
                ? 1
                : 0;
        const color =
          hue * SHADES +
          Math.min(SHADES - 1, Math.floor(weighted * SHADES * 1.24));
        ctx.drawImage(
          atlas,
          index * PITCH_X,
          color * PITCH_Y,
          PITCH_X,
          PITCH_Y,
          x,
          y,
          PITCH_X,
          PITCH_Y,
        );
      }
      drawText(t, status);
      if (dissolve > 0) {
        ctx.setTransform(scale, 0, 0, scale, width / 2, height / 2);
        ctx.globalAlpha = Math.sin(shutdown * Math.PI) * 0.85;
        ctx.shadowColor = "#9dffbc";
        ctx.shadowBlur = 12 * scale;
        ctx.fillStyle = "#cfffd0";
        ctx.fillRect(
          -390 * (1 - shutdown * 0.88),
          -1,
          780 * (1 - shutdown * 0.88),
          2,
        );
        ctx.shadowBlur = 0;
        ctx.globalAlpha = 1;
      }
      return true;
    },
    dispose() {
      canvas.width = canvas.height = 0;
      src.width = atlas.width = 0;
    },
  };
}
