// A button whose face is drawn by a small WebGL2 shader: a softly domed, lit surface in the theme's colour, and
// ripples that run out from where it's pressed (a bright ring that bends the light on the face, a soft wake
// behind it). In the spirit of Magic UI's "Ripple Button Shader"; written for this panel, in its own colours.
//
// It draws only while a ripple is running (otherwise one still frame), follows the theme as it changes, and lets
// go of its WebGL context when unmounted. Without WebGL2 the button keeps its CSS background and gets a CSS
// ripple; under "reduce motion" there is no ripple at all.
import { type ButtonHTMLAttributes, forwardRef, type KeyboardEvent, type PointerEvent, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

const MAX_RIPPLES = 4;
const DURATION = 0.9; // seconds a ripple runs

const VERTEX = `#version 300 es
in vec2 pos;
void main() { gl_Position = vec4(pos, 0.0, 1.0); }`;

// p: pixel from the top left. The face is the button's rounded shape (a circle for a round button), lit from the
// top left; each ripple is a ring travelling outward that tilts the surface (so it catches the light) with a wake.
const FRAGMENT = `#version 300 es
precision highp float;
uniform vec2 res;
uniform vec3 base;
uniform float radius;
uniform float t;
uniform float hover;
uniform vec4 rip[${MAX_RIPPLES}]; // x, y (px), start time, strength (0: none)
out vec4 o;

float box(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, res.y - gl_FragCoord.y);
  vec2 c = res * 0.5;
  float d = box(p - c, c, radius);
  float inside = clamp(0.5 - d, 0.0, 1.0); // anti-aliased edge
  if (inside <= 0.0) { o = vec4(0.0); return; }
  float span = max(res.x, res.y);
  // a gentle dome (y runs down here): the normal leans outward from the middle
  vec2 q = (p - c) / (span * 0.5);
  vec3 n = normalize(vec3(q * 0.42, 1.0));
  float glow = 0.0;
  for (int i = 0; i < ${MAX_RIPPLES}; i++) {
    vec4 r = rip[i];
    if (r.w <= 0.0) continue;
    float age = (t - r.z) / ${DURATION.toFixed(2)};
    if (age < 0.0 || age > 1.0) continue;
    vec2 dp = p - r.xy;
    float dist = length(dp);
    float front = age * span * 1.15;
    float width = span * 0.16;
    float x = (dist - front) / width;
    float fade = (1.0 - age) * (1.0 - age) * r.w;
    float ring = exp(-x * x) * fade;
    n.xy += (dp / max(dist, 1e-3)) * ring * sin(x * 2.6) * 1.1; // the ring bends the face
    glow += ring * 0.9 + smoothstep(front, 0.0, dist) * fade * 0.18; // and the wake behind it
  }
  n = normalize(n);
  // light from the top left (y down), the viewer straight in front: the face keeps the theme's own colour where it
  // faces the viewer, a little lighter toward the light, a little darker away from it
  vec3 light = normalize(vec3(-0.5, -0.6, 1.0));
  float diffuse = dot(n, light) - dot(vec3(0.0, 0.0, 1.0), light);
  float spec = pow(max(dot(reflect(-light, n), vec3(0.0, 0.0, 1.0)), 0.0), 24.0);
  vec3 col = base * (1.0 + 0.55 * diffuse) + vec3(spec * 0.28 + glow * 0.3 + hover * 0.04);
  // a fine inner rim of light along the top edge
  col += vec3(0.08) * smoothstep(-2.5, 0.0, d) * smoothstep(c.y, 0.0, p.y);
  o = vec4(clamp(col, 0.0, 1.0) * inside, inside);
}`;

interface GL {
  gl: WebGL2RenderingContext;
  loc: Record<'res' | 'base' | 'radius' | 't' | 'hover' | 'rip', WebGLUniformLocation | null>;
}

function setup(canvas: HTMLCanvasElement): GL | null {
  const gl = canvas.getContext('webgl2', { premultipliedAlpha: true, antialias: false, alpha: true });
  if (!gl) return null;
  const compile = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader');
    return s;
  };
  try {
    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAGMENT));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? 'link');
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const at = gl.getAttribLocation(prog, 'pos');
    gl.enableVertexAttribArray(at);
    gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
    const u = (n: string) => gl.getUniformLocation(prog, n);
    return { gl, loc: { res: u('res'), base: u('base'), radius: u('radius'), t: u('t'), hover: u('hover'), rip: u('rip') } };
  } catch (e) {
    console.warn('ripple button: no shader, using the plain button', e);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return null;
  }
}

/** A CSS colour (any syntax the browser knows, oklch included) as 0..1 RGB. */
function rgbOf(css: string): [number, number, number] {
  const c = document.createElement('canvas').getContext('2d');
  if (!c) return [0.2, 0.2, 0.2];
  c.fillStyle = '#000';
  c.fillStyle = css;
  c.fillRect(0, 0, 1, 1);
  const d = c.getImageData(0, 0, 1, 1).data;
  return [d[0]! / 255, d[1]! / 255, d[2]! / 255];
}

const reducedMotion = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export const RippleButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement>>(function RippleButton(
  { className, children, onPointerDown, onKeyDown, disabled, ...props },
  ref,
) {
  const button = useRef<HTMLButtonElement>(null);
  useImperativeHandle(ref, () => button.current!);
  const canvas = useRef<HTMLCanvasElement>(null);
  const state = useRef({
    gl: null as GL | null,
    ripples: [] as { x: number; y: number; t: number; s: number }[],
    raf: 0,
    start: 0,
    hover: 0,
    base: [0.2, 0.2, 0.2] as [number, number, number],
    draw: () => {},
  });
  const [shader, setShader] = useState(false);
  const [cssRipples, setCssRipples] = useState<{ id: number; x: number; y: number; size: number }[]>([]);

  useEffect(() => {
    const el = button.current;
    const cv = canvas.current;
    if (!el || !cv) return;
    const s = state.current;
    s.gl = setup(cv);
    setShader(!!s.gl);
    if (!s.gl) return;
    const { gl, loc } = s.gl;
    s.start = performance.now();
    const now = () => (performance.now() - s.start) / 1000;
    const readColour = () => {
      s.base = rgbOf(getComputedStyle(el).backgroundColor);
    };
    const size = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      cv.width = Math.max(1, Math.round(el.clientWidth * dpr));
      cv.height = Math.max(1, Math.round(el.clientHeight * dpr));
      gl.viewport(0, 0, cv.width, cv.height);
    };
    s.draw = () => {
      const t = now();
      s.ripples = s.ripples.filter((r) => t - r.t < DURATION);
      const data = new Float32Array(MAX_RIPPLES * 4);
      s.ripples.slice(-MAX_RIPPLES).forEach((r, i) => data.set([r.x, r.y, r.t, r.s], i * 4));
      gl.uniform2f(loc.res, cv.width, cv.height);
      gl.uniform3f(loc.base, ...s.base);
      gl.uniform1f(loc.radius, Math.min(cv.width, cv.height) / 2);
      gl.uniform1f(loc.t, t);
      gl.uniform1f(loc.hover, s.hover);
      gl.uniform4fv(loc.rip, data);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      // keep going only while a ripple runs
      s.raf = s.ripples.length ? requestAnimationFrame(s.draw) : 0;
    };
    readColour();
    size();
    s.draw();
    // the theme can change at any time: its colour, then a redraw
    const mo = new MutationObserver(() => {
      readColour();
      if (!s.raf) s.draw();
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] });
    const ro = new ResizeObserver(() => {
      size();
      if (!s.raf) s.draw();
    });
    ro.observe(el);
    const lost = (e: Event) => {
      e.preventDefault();
      setShader(false); // the GPU took the context back: the plain button again
    };
    cv.addEventListener('webglcontextlost', lost);
    return () => {
      cancelAnimationFrame(s.raf);
      mo.disconnect();
      ro.disconnect();
      cv.removeEventListener('webglcontextlost', lost);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      s.gl = null;
    };
  }, []);

  /** A ripple from (x, y) in CSS px inside the button. */
  const ripple = (x: number, y: number) => {
    const el = button.current;
    if (!el || disabled || reducedMotion()) return;
    el.dataset.ripples = String(Number(el.dataset.ripples ?? 0) + 1); // how many it has started (tests)
    const s = state.current;
    if (shader && s.gl) {
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      s.ripples.push({ x: x * dpr, y: y * dpr, t: (performance.now() - s.start) / 1000, s: 1 });
      if (!s.raf) s.draw();
      return;
    }
    const size = Math.max(el.clientWidth, el.clientHeight) * 2.4;
    const id = performance.now();
    setCssRipples((r) => [...r.slice(-2), { id, x, y, size }]);
  };

  return (
    <button
      ref={button}
      disabled={disabled}
      className={cn('relative isolate overflow-hidden', shader && 'shadow-none', className)}
      onPointerDown={(e: PointerEvent<HTMLButtonElement>) => {
        const r = e.currentTarget.getBoundingClientRect();
        ripple(e.clientX - r.left, e.clientY - r.top);
        onPointerDown?.(e);
      }}
      onKeyDown={(e: KeyboardEvent<HTMLButtonElement>) => {
        if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) {
          const el = e.currentTarget;
          ripple(el.clientWidth / 2, el.clientHeight / 2);
        }
        onKeyDown?.(e);
      }}
      data-surface={shader ? 'shader' : 'css'}
      {...props}
    >
      <canvas ref={canvas} aria-hidden className={cn('pointer-events-none absolute inset-0 -z-10 size-full', !shader && 'hidden')} />
      {!shader &&
        cssRipples.map((r) => (
          <span
            key={r.id}
            aria-hidden
            className="ripple-css pointer-events-none absolute -z-10 rounded-full bg-current"
            style={{ left: r.x - r.size / 2, top: r.y - r.size / 2, width: r.size, height: r.size }}
            onAnimationEnd={() => setCssRipples((all) => all.filter((x) => x.id !== r.id))}
          />
        ))}
      {children}
    </button>
  );
});
