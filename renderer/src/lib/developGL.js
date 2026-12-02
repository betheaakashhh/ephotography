// Live preview for the Image Editor: one WebGL2 fragment shader does geometry (any 3x3
// homography: perspective, rotation, flip, crop, zoom), detail, tone, colour and vignette on
// the ~2400 px proxy, so every slider is instant.
//
// The tone maths is a line-by-line mirror of engine/ephoto_engine/develop.py (tone, detail,
// blurred_source). Change both together.
import { ADJUSTMENTS } from '../../../shared/develop.js';

const VERT = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

const FRAG = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform sampler2D uBlur;
uniform vec2 uSrcSize;
uniform mat3 uMinv;      // target px (y down) -> source px
uniform vec2 uTarget;    // target size in px
uniform vec4 uOut;       // x0, y0, x1, y1: the visible output (outside = background)
uniform vec4 uVig;       // x, y, w, h of the output, for the vignette
uniform vec4 uBg;
uniform float uA[14];    // adjustments / 100, in shared/develop.js ADJUSTMENTS order
uniform int uMono;
uniform int uNeutral;    // 1 = show the source untouched (Before)
out vec4 outColor;

const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);
float luma(vec3 c) { return dot(c, LUMA); }

void main() {
  vec2 p = vec2(gl_FragCoord.x, uTarget.y - gl_FragCoord.y);
  if (p.x < uOut.x || p.y < uOut.y || p.x > uOut.z || p.y > uOut.w) { outColor = uBg; return; }
  vec3 q = uMinv * vec3(p, 1.0);
  vec2 s = q.xy / q.z;
  if (s.x < 0.0 || s.y < 0.0 || s.x > uSrcSize.x || s.y > uSrcSize.y) { outColor = uBg; return; }
  vec2 uv = s / uSrcSize;
  vec3 s0 = texture(uSrc, uv).rgb;
  if (uNeutral == 1) { outColor = vec4(s0, 1.0); return; }

  float exposure = uA[0], contrast = uA[1], highlights = uA[2], shadows = uA[3], whites = uA[4], blacks = uA[5];
  float temperature = uA[6], tint = uA[7], vibrance = uA[8], saturation = uA[9];
  float sharpen = uA[10], clarity = uA[11], denoise = uA[12], vignette = uA[13];

  // ---- detail (3x3 taps, 1.5 texels apart) - mirror of develop.detail()
  vec3 c = s0;
  if (denoise > 0.0 || sharpen > 0.0) {
    vec2 t = 1.5 / uSrcSize;
    vec3 n[8];
    n[0] = texture(uSrc, uv + vec2(-t.x, 0.0)).rgb;
    n[1] = texture(uSrc, uv + vec2(t.x, 0.0)).rgb;
    n[2] = texture(uSrc, uv + vec2(0.0, -t.y)).rgb;
    n[3] = texture(uSrc, uv + vec2(0.0, t.y)).rgb;
    n[4] = texture(uSrc, uv + vec2(-t.x, -t.y)).rgb;
    n[5] = texture(uSrc, uv + vec2(t.x, -t.y)).rgb;
    n[6] = texture(uSrc, uv + vec2(-t.x, t.y)).rgb;
    n[7] = texture(uSrc, uv + vec2(t.x, t.y)).rgb;
    vec3 col = s0;
    if (denoise > 0.0) {
      vec3 acc = s0;
      float wsum = 1.0;
      for (int i = 0; i < 8; i++) {
        vec3 d = n[i] - s0;
        float w = exp(-dot(d, d) / (2.0 * 0.08 * 0.08)) * (i >= 4 ? 0.7 : 1.0);
        acc += w * n[i];
        wsum += w;
      }
      col = s0 + (acc / wsum - s0) * denoise;
    }
    if (sharpen > 0.0) {
      vec3 box = s0;
      for (int i = 0; i < 8; i++) box += n[i];
      box /= 9.0;
      col = col + sharpen * 1.5 * (s0 - box);
    }
    c = col;
  }
  float ls = luma(s0);
  float lb = luma(texture(uBlur, uv).rgb);

  // ---- tone - mirror of develop.tone()
  vec3 lin = pow(max(c, vec3(0.0)), vec3(2.2));
  lin.r *= 1.0 + 0.18 * temperature;
  lin.b *= 1.0 - 0.18 * temperature;
  lin.g *= 1.0 - 0.12 * tint;
  lin *= exp2(2.0 * exposure);
  c = pow(max(lin, vec3(0.0)), vec3(1.0 / 2.2));

  if (contrast >= 0.0) {
    vec3 cc = clamp(c, 0.0, 1.0);
    c = c + (cc * cc * (3.0 - 2.0 * cc) - c) * contrast;
  } else {
    c = c + ((0.5 + (c - 0.5) * 0.55) - c) * (-contrast);
  }

  float L = luma(c);
  float ms = 1.0 - smoothstep(0.0, 0.55, L);
  float mh = smoothstep(0.45, 1.0, L);
  c = c + 0.28 * (shadows * ms + highlights * mh);

  float bp = -0.12 * blacks;
  float wp = 1.0 - 0.2 * whites;
  c = (c - bp) / (wp - bp);

  if (clarity != 0.0) {
    float Lc = clamp(luma(c), 0.0, 1.0);
    float mid = 1.0 - abs(2.0 * Lc - 1.0);
    c = c + clarity * 0.9 * (ls - lb) * (0.35 + 0.65 * mid);
  }

  L = luma(c);
  float sat = clamp(max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)), 0.0, 1.0);
  float f = 1.0 + saturation;
  if (vibrance >= 0.0) f *= 1.0 + vibrance * (1.0 - sat);
  else f *= 1.0 + 0.6 * vibrance;
  c = L + (c - L) * f;
  if (uMono == 1) c = vec3(luma(c));

  if (vignette != 0.0) {
    vec2 vu = (p - uVig.xy) / uVig.zw;
    float d = length((vu - 0.5) * 2.0) / sqrt(2.0);
    float m = smoothstep(0.35, 1.0, d);
    c = vignette < 0.0 ? c * (1.0 + vignette * 0.75 * m) : c + (1.0 - c) * vignette * 0.75 * m;
  }
  outColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

export const BLUR_DOWNSCALE = 4;
export const CLARITY_SIGMA = 0.015;

function compile(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(`Shader: ${gl.getShaderInfoLog(sh)}`);
  return sh;
}

/** Normalised-convolution blur of a 1/4-size copy, same as develop.blurred_source(). */
export function makeBlurCanvas(img) {
  const W = img.naturalWidth || img.width;
  const H = img.naturalHeight || img.height;
  const w = Math.max(1, Math.round(W / BLUR_DOWNSCALE));
  const h = Math.max(1, Math.round(H / BLUR_DOWNSCALE));
  const small = document.createElement('canvas');
  small.width = w;
  small.height = h;
  small.getContext('2d').drawImage(img, 0, 0, w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const x = c.getContext('2d');
  // transparent outside the picture: WebGL un-premultiplies on upload, which divides by the
  // coverage - i.e. the edge pixels are averaged only over the picture (normalised convolution)
  x.filter = `blur(${Math.max(0.5, (CLARITY_SIGMA * Math.max(W, H)) / BLUR_DOWNSCALE)}px)`;
  x.drawImage(small, 0, 0);
  return c;
}

export class DevelopRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', { premultipliedAlpha: false, antialias: false, preserveDrawingBuffer: true });
    if (!gl) throw new Error('WebGL 2 is not available on this PC');
    this.gl = gl;
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(`Program: ${gl.getProgramInfoLog(prog)}`);
    this.prog = prog;
    const buf = gl.createBuffer();
    this.buf = buf;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'aPos');
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.u = {};
    for (const n of ['uSrc', 'uBlur', 'uSrcSize', 'uMinv', 'uTarget', 'uOut', 'uVig', 'uBg', 'uA', 'uMono', 'uNeutral']) this.u[n] = gl.getUniformLocation(prog, n);
    this.tex = { src: null, blur: null, raw: null, rawBlur: null };
    this.size = { w: 1, h: 1 };
    this.rawSize = { w: 1, h: 1 };
  }

  _texture(source, mip) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    if (mip) {
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    } else gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    return t;
  }

  _drop(...ts) {
    for (const t of ts) if (t) this.gl.deleteTexture(t);
  }

  /** The picture being edited (retouched proxy) and, separately, the untouched one for Before. */
  setSource(img, { raw = false } = {}) {
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    const tex = this._texture(img, true);
    const blur = this._texture(makeBlurCanvas(img), false);
    if (raw) {
      this._drop(this.tex.raw, this.tex.rawBlur);
      Object.assign(this.tex, { raw: tex, rawBlur: blur });
      this.rawSize = { w, h };
    } else {
      if (this.tex.src !== this.tex.raw) this._drop(this.tex.src, this.tex.blur);
      Object.assign(this.tex, { src: tex, blur });
      this.size = { w, h };
    }
  }

  /** Use the untouched picture as the edited one too (no retouch strokes). */
  useRawAsSource() {
    if (this.tex.src && this.tex.src !== this.tex.raw) this._drop(this.tex.src, this.tex.blur);
    Object.assign(this.tex, { src: this.tex.raw, blur: this.tex.rawBlur });
    this.size = { ...this.rawSize };
  }

  get ready() {
    return !!this.tex.src;
  }

  /**
   * Draw into the canvas (or the bound framebuffer).
   * minv: target px -> source px. out: [x0,y0,x1,y1] visible region. vig: [x,y,w,h] output rect.
   */
  render({ minv, adjust, out, vig, bg = [0, 0, 0, 0], neutral = false, raw = false, target }) {
    const gl = this.gl;
    const tw = target?.w ?? this.canvas.width;
    const th = target?.h ?? this.canvas.height;
    const tex = raw ? this.tex.raw : this.tex.src;
    const blur = raw ? this.tex.rawBlur : this.tex.blur;
    const size = raw ? this.rawSize : this.size;
    if (!tex) return;
    gl.viewport(0, 0, tw, th);
    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(this.u.uSrc, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, blur);
    gl.uniform1i(this.u.uBlur, 1);
    gl.uniform2f(this.u.uSrcSize, size.w, size.h);
    // row-major 3x3 -> GLSL column-major
    const m = minv;
    gl.uniformMatrix3fv(this.u.uMinv, false, [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]]);
    gl.uniform2f(this.u.uTarget, tw, th);
    gl.uniform4f(this.u.uOut, ...(out || [0, 0, tw, th]));
    gl.uniform4f(this.u.uVig, ...(vig || [0, 0, tw, th]));
    gl.uniform4f(this.u.uBg, ...bg);
    gl.uniform1fv(this.u.uA, ADJUSTMENTS.map((a) => (adjust?.[a.key] || 0) / 100));
    gl.uniform1i(this.u.uMono, adjust?.mono ? 1 : 0);
    gl.uniform1i(this.u.uNeutral, neutral ? 1 : 0);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  /** Render the output at a small size off-screen and return its RGBA pixels (histogram, auto). */
  readOutput({ minv, w, h, adjust, neutral = false, raw = false }) {
    const gl = this.gl;
    const fbTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, fbTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, fbTex, 0);
    this.render({ minv, adjust, out: [0, 0, w, h], vig: [0, 0, w, h], neutral, raw, target: { w, h } });
    const px = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb);
    gl.deleteTexture(fbTex);
    return px;
  }

  /** Free our GPU objects. The context itself is left alone on purpose: React StrictMode (and a remount) hands
   *  the same canvas to the next renderer, and a context that was "lost" can never be used again. It is freed
   *  with the canvas. */
  dispose() {
    const gl = this.gl;
    this._drop(this.tex.src !== this.tex.raw ? this.tex.src : null, this.tex.src !== this.tex.raw ? this.tex.blur : null, this.tex.raw, this.tex.rawBlur);
    this.tex = { src: null, blur: null, raw: null, rawBlur: null };
    gl.deleteProgram(this.prog);
    gl.deleteBuffer(this.buf);
    gl.deleteVertexArray(this.vao);
  }
}

/** 256-bin histograms (r, g, b, luma) + the statistics autoAdjust() needs. */
export function histogram(px) {
  const r = new Uint32Array(256);
  const g = new Uint32Array(256);
  const b = new Uint32Array(256);
  const l = new Uint32Array(256);
  let n = 0;
  let sr = 0;
  let sg = 0;
  let sb = 0;
  for (let i = 0; i < px.length; i += 4) {
    if (px[i + 3] === 0) continue;
    r[px[i]]++;
    g[px[i + 1]]++;
    b[px[i + 2]]++;
    l[Math.round(0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2])]++;
    sr += px[i];
    sg += px[i + 1];
    sb += px[i + 2];
    n++;
  }
  const pct = (q) => {
    let acc = 0;
    const target = q * n;
    for (let i = 0; i < 256; i++) if ((acc += l[i]) >= target) return i / 255;
    return 1;
  };
  return {
    r, g, b, l, n,
    stats: n ? { p01: pct(0.01), p50: pct(0.5), p99: pct(0.99), meanR: sr / n / 255, meanG: sg / n / 255, meanB: sb / n / 255 } : null,
    clipLow: n ? l[0] / n : 0,
    clipHigh: n ? l[255] / n : 0,
  };
}
