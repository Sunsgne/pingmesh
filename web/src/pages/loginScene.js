// 3D 粒子 Logo 爆炸与全球骨干光束场景（WebGL2 + 2D Canvas 优雅回退）

const FOV_SCALE = 1 / Math.tan((25 * Math.PI) / 180);
const BASE_EYE = [0, 3, 0];
const BASE_PITCH = -0.07;
const FAR_DEPTH = 105;
const BEAM_TAIL = 15;

// 舞台上的 3 个核心枢纽位置（与城市标注一一对应）
const HUB_ANCHORS = [
  [0.5, 0.5, 19],
  [0.14, 0.86, 24],
  [0.84, 0.14, 26],
];

// ZENLENET 几何 Logo 的折线与圆环，用于把 86% 的初始粒子精准排布成 Logo 轮廓
const LOGO_POLYLINES = [
  [84, 22, 61, 36.5, 61, 98.5, 86, 113],
  [162, 47, 177, 56, 177, 98.5, 153, 113],
  [126, 24, 164, 24],
];
const LOGO_CIRCLES = [
  [24, 68, 10.5, 3.7],
  [216, 68, 10.5, 3.7],
  [120, 68, 17, 4.2],
  [117, 24, 7, 7],
];

function mulberry32(seed) {
  return () => {
    seed = (seed + 1831565813) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleLogoPoint(rand) {
  const weights = [
    ...LOGO_POLYLINES.map((pts) => {
      let len = 0;
      for (let i = 2; i < pts.length; i += 2) len += Math.hypot(pts[i] - pts[i - 2], pts[i + 1] - pts[i - 1]);
      return len;
    }),
    ...LOGO_CIRCLES.map(([, , r]) => 6.28 * r * 1.15),
  ];
  let pick = rand() * weights.reduce((a, b) => a + b, 0);
  const idx = weights.findIndex((w) => (pick -= w) < 0);
  pick += weights[idx];

  if (idx >= LOGO_POLYLINES.length) {
    const [cx, cy, r, band] = LOGO_CIRCLES[idx - LOGO_POLYLINES.length];
    const ang = rand() * 6.283;
    const rad = r === band ? 14 * Math.sqrt(rand()) : r + (rand() * 2 - 1) * band;
    return [cx + Math.cos(ang) * rad, cy + Math.sin(ang) * rad];
  }
  const poly = LOGO_POLYLINES[idx];
  for (let i = 2; ; i += 2) {
    const dx = poly[i] - poly[i - 2];
    const dy = poly[i + 1] - poly[i - 1];
    const seg = Math.hypot(dx, dy);
    if (pick <= seg || i + 2 >= poly.length) {
      const jitter = (rand() * 2 - 1) * 4;
      return [poly[i - 2] + (dx * pick - dy * jitter) / seg, poly[i - 1] + (dy * pick + dx * jitter) / seg];
    }
    pick -= seg;
  }
}

function unproject(sx, sy, depth, w, h) {
  const rx = ((sx / w) * 2 - 1) * (w / h) * (depth / FOV_SCALE);
  const ry = (1 - (sy / h) * 2) * (depth / FOV_SCALE);
  const cp = Math.cos(BASE_PITCH);
  const sp = Math.sin(BASE_PITCH);
  return [BASE_EYE[0] + rx, BASE_EYE[1] + ry * cp + depth * sp, BASE_EYE[2] + ry * sp - depth * cp];
}

function buildGraph(w, h, stage, phone) {
  const rand = mulberry32(phone ? 11 : 7);
  const pts = [];
  const sizes = [];
  const depthScale = phone ? 0.72 : 1;

  for (const [hx, hy, hz] of HUB_ANCHORS) {
    pts.push(unproject(stage.x + hx * stage.w, stage.y + hy * stage.h, hz * depthScale, w, h));
    sizes.push(1.7);
  }

  const stageCount = phone ? 17 : 40;
  const placed = HUB_ANCHORS.map(([hx, hy]) => [hx * stage.w, hy * stage.h]);
  for (let i = 0; i < stageCount; i++) {
    let best = [0, 0];
    let bestDist = -1;
    for (let k = 0; k < 9; k++) {
      const cand = [(rand() * 1.16 - 0.08) * stage.w, (rand() * 1.16 - 0.08) * stage.h];
      const d = Math.min(...placed.map((p) => Math.hypot(p[0] - cand[0], p[1] - cand[1])));
      if (d > bestDist) {
        bestDist = d;
        best = cand;
      }
    }
    placed.push(best);
    pts.push(unproject(stage.x + best[0], stage.y + best[1], (15 + 17 * rand()) * depthScale, w, h));
    sizes.push(0.8 + rand() * 0.5);
  }

  const stageLen = pts.length;
  const total = phone ? 480 : 1350;
  while (pts.length < total) {
    const upper = rand() < 0.17;
    const sx = (rand() * 1.24 - 0.12) * w;
    const sy = (upper ? rand() * 0.62 - 0.12 : 0.4 + rand() * 0.72 + (rand() - 0.5) * 0.16) * h;
    const depth = 13 + (34 + 50 * (1 - sy / h)) * rand() ** 0.8;
    pts.push(unproject(sx, sy, depth, w, h));
    sizes.push(0.6 + rand() ** 4 * 0.9);
  }

  const edges = [];
  const edgeSeen = new Set();
  const addEdge = (a, b, light) => {
    const key = Math.min(a, b) * 4096 + Math.max(a, b);
    if (a !== b && !edgeSeen.has(key)) {
      edgeSeen.add(key);
      edges.push([a, b, light]);
    }
  };
  const flat = new Float64Array(pts.flat());
  const dist2 = (a, b, zw) => {
    const dx = flat[a * 3] - flat[b * 3];
    const dy = flat[a * 3 + 1] - flat[b * 3 + 1];
    const dz = flat[a * 3 + 2] - flat[b * 3 + 2];
    return dx * dx + 1.4 * dy * dy + zw * dz * dz;
  };

  for (let i = 0; i < stageLen; i++) {
    const near = Array.from({ length: stageLen }, (_, j) => j)
      .filter((j) => j !== i)
      .sort((a, b) => dist2(i, a, 0.5) - dist2(i, b, 0.5));
    for (const j of near.slice(0, i < 3 ? 3 : 1 + +(rand() < 0.6))) addEdge(i, j, 0.55 + rand() * 0.5);
  }
  for (let i = stageLen; i < pts.length; i++) {
    if (rand() < 0.2) continue;
    let best = -1;
    let bestD = Infinity;
    for (let j = 0; j < pts.length; j++) {
      const d = j === i ? Infinity : dist2(i, j, 0.1);
      if (d < bestD) {
        bestD = d;
        best = j;
      }
    }
    addEdge(i, best, 0.4 + rand() * 0.6);
  }
  for (let i = 0; i < pts.length * 0.42; i++) {
    const a = Math.floor(rand() * pts.length);
    let best = -1;
    let bestD = Infinity;
    for (let k = pts.length / 16; k > 0; k--) {
      const b = Math.floor(rand() * pts.length);
      const d = b === a ? Infinity : dist2(a, b, 0.12);
      if (d < bestD) {
        bestD = d;
        best = b;
      }
    }
    addEdge(a, best, 0.3 + rand() ** 2 * 0.75);
  }

  const at = new Float32Array(pts.length * 4);
  const logo = new Float32Array(pts.length * 2).fill(-1);
  pts.forEach((p, i) => {
    at.set([...p, rand()], i * 4);
    if (rand() < 0.86) logo.set(sampleLogoPoint(rand), i * 2);
  });

  return {
    at,
    logo,
    size: new Float32Array(sizes),
    edges,
    stage: Array.from({ length: stageLen }, (_, i) => i),
  };
}

function findBeamPath(graph, from, to, rand) {
  const dist = new Map([[from, 0]]);
  const prev = new Map();
  const open = new Set([from]);
  const segLen = (a, b) =>
    Math.hypot(
      graph.at[a * 4] - graph.at[b * 4],
      graph.at[a * 4 + 1] - graph.at[b * 4 + 1],
      graph.at[a * 4 + 2] - graph.at[b * 4 + 2],
    );
  const stageEdges = graph.edges.filter(([a, b]) => a < graph.stage.length && b < graph.stage.length);
  const weights = stageEdges.map(([a, b]) => segLen(a, b) ** 1.5 * (0.6 + rand()));

  while (open.size) {
    let cur = -1;
    for (const id of open) if (cur < 0 || dist.get(id) < dist.get(cur)) cur = id;
    open.delete(cur);
    if (cur === to) break;
    stageEdges.forEach(([a, b], idx) => {
      const nxt = a === cur ? b : b === cur ? a : -1;
      if (nxt < 0) return;
      const cand = dist.get(cur) + weights[idx];
      if (cand < (dist.get(nxt) ?? Infinity)) {
        dist.set(nxt, cand);
        prev.set(nxt, cur);
        open.add(nxt);
      }
    });
  }
  if (!prev.has(to)) return [];
  const path = [to];
  while (path[0] !== from) path.unshift(prev.get(path[0]));
  return path;
}

const SHADER_HEAD = `#version 300 es
precision highp float;
uniform vec2 uRes;uniform vec3 uEye;uniform mat3 uRot;uniform float uT,uDpr,uShow,uLogo;uniform vec4 uQuiet,uWords;uniform vec3 uPoint;
const vec3 GREEN=vec3(0.,.541,.235),LIT=vec3(.09,.80,.40),PALE=vec3(.85,.90,.87);
`;

const SHADER_VERT_UTIL = `${SHADER_HEAD}
const float F=${FOV_SCALE.toFixed(4)};
vec3 live(vec4 p){return p.xyz+.32*sin(uT*vec3(.23,.19,.17)+p.w*vec3(6.3,12.9,18.1));}
vec3 seen(vec4 p){return uRot*(live(p)-uEye);}
vec2 flat2(vec3 v){return v.xy*F/-v.z*vec2(uRes.y/uRes.x,1.);}
float glow(float hit){float a=uT-hit;return a<0.?0.:(1.-exp(-a*16.))*exp(-a*.85);}
`;

const SHADER_FRAG_UTIL = `
float off(vec2 p,vec4 b){return smoothstep(0.,150.*uDpr,length(max(abs(p-b.xy)-b.zw,0.)));}
float quiet(vec2 p){return mix(.1,1.,off(p,uQuiet))*mix(.7,1.,off(p,uWords));}
float hand(vec2 p){vec2 d=(p-uPoint.xy)/(170.*uDpr);return uPoint.z*exp(-dot(d,d));}
float grain(vec2 p){return(fract(sin(dot(p,vec2(12.9898,78.233)))*43758.5453)-.5)/255.;}
`;

const LINE_SHADERS = [
  `${SHADER_VERT_UTIL}
layout(location=0) in vec4 a;layout(location=1) in vec4 b;layout(location=2) in float light;layout(location=3) in vec2 hit;
out float across,shade;out vec2 heat;out float along;
void main(){
  vec3 A=seen(a),B=seen(b);const float N=-3.;
  if(A.z>N&&B.z>N||uLogo>.98){gl_Position=vec4(2,2,0,1);return;}
  if(A.z>N)A=mix(A,B,(A.z-N)/(A.z-B.z));if(B.z>N)B=mix(B,A,(B.z-N)/(B.z-A.z));
  along=float(gl_VertexID&1);across=float(gl_VertexID>>1)*2.-1.;
  vec2 p=flat2(A),q=flat2(B),d=normalize((q-p)*uRes+1e-5);
  float half_=.5*max(1.,.7*uDpr),wide=half_+1.;
  float z=-mix(A.z,B.z,along);
  shade=light*(.055+.13*pow(smoothstep(${FAR_DEPTH}.,8.,z),1.6))*smoothstep(3.,8.,z)*pow(1.-uLogo,3.)*uShow;
  heat=vec2(glow(hit.x),glow(hit.y));
  across*=wide;
  gl_Position=vec4(mix(p,q,along)+vec2(-d.y,d.x)*across*2./uRes,0,1);
}`,
  `${SHADER_HEAD}${SHADER_FRAG_UTIL}
in float across,shade;in vec2 heat;in float along;out vec4 color;
void main(){
  float half_=.5*max(1.,.7*uDpr);
  float ink=clamp(half_+.5-abs(across),0.,1.);
  float warm=heat.x*pow(1.-along,1.5)+heat.y*pow(along,1.5),near=hand(gl_FragCoord.xy);
  vec3 c=PALE*shade*(1.+1.5*near)+LIT*(warm*.55+near*shade*1.1)*step(.001,shade);
  color=vec4(c*ink*quiet(gl_FragCoord.xy),1);
}`,
];

const DOT_SHADERS = [
  `${SHADER_VERT_UTIL}${SHADER_FRAG_UTIL}
layout(location=0) in vec4 a;layout(location=1) in vec2 logo;layout(location=2) in float size;layout(location=3) in float hit;layout(location=4) in float kind;
uniform vec4 uMark;
out vec3 tint;out float crisp;
void main(){
  vec3 v=seen(a);float z=-v.z;
  float k=logo.x<0.?0.:smoothstep(0.,1.,clamp(uLogo*1.55-a.w*.55,0.,1.));
  if(z<1.&&k<=0.){gl_Position=vec4(2,2,0,1);gl_PointSize=1.;return;}
  vec2 p=z<1.?vec2(0.):flat2(v);
  vec2 g=(uMark.xy+(logo-vec2(120.,63.))*vec2(1.,-1.)*uMark.z)/uRes*2.-1.;
  vec2 turn=(p-g)*uRes;turn=vec2(-turn.y,turn.x)*.16*sin(3.1416*k)/uRes;
  p=mix(p,g,k)+turn;
  float s=clamp(640./z,13.,38.)*size,warm=glow(hit);
  float b=(.16+.62*pow(smoothstep(${FAR_DEPTH}.,9.,z),1.5))*mix(.66,1.08,smoothstep(.6,1.3,size))*smoothstep(1.5,7.,z)*(.8+.2*sin(uT*.9+a.w*40.));
  if(logo.x<0.)b*=pow(1.-uLogo,2.);
  vec2 px=(p*.5+.5)*uRes;
  b=mix(b*quiet(px)*(1.+.9*hand(px)),.85,k);s=mix(s*(1.+.45*warm),uMark.w,k);
  tint=mix(mix(PALE,LIT,max(max(warm*.8,kind*.85),hand(px)*.45)),vec3(.06,.72,.34),k)*(b+warm*.6)*uShow;
  crisp=k;gl_PointSize=max(s*uDpr,2.);gl_Position=vec4(p,0,1);
}`,
  `${SHADER_HEAD}${SHADER_FRAG_UTIL}
in vec3 tint;in float crisp;out vec4 color;
void main(){
  float r=length(gl_PointCoord*2.-1.);float edge=smoothstep(1.,.55,r);
  float light=mix(.92*exp(-r*r*30.)+.36*exp(-r*r*6.5),exp(-r*r*5.),crisp);
  color=vec4(tint*light*edge+grain(gl_FragCoord.xy),1);
}`,
];

const BEAM_SHADERS = [
  `${SHADER_VERT_UTIL}
layout(location=0) in vec4 a;layout(location=1) in vec4 b;layout(location=2) in vec2 way;
flat out vec2 A,B,run;out vec2 P;out float wide;
void main(){
  vec3 u=seen(a),v=seen(b);
  float along=float(gl_VertexID&1),across=float(gl_VertexID>>1)*2.-1.;
  A=(flat2(u)*.5+.5)*uRes;B=(flat2(v)*.5+.5)*uRes;run=way;
  vec2 d=normalize(B-A+1e-5);float room=34.*uDpr;
  wide=clamp(50./-mix(u.z,v.z,along),1.,uRes.x<uRes.y?2.:2.6)*uDpr;
  P=mix(A,B,along)+d*(along*2.-1.)*room+vec2(-d.y,d.x)*across*room;
  gl_Position=vec4(P/uRes*2.-1.,0,1);
}`,
  `${SHADER_HEAD}${SHADER_FRAG_UTIL}
flat in vec2 A,B,run;in vec2 P;in float wide;uniform vec2 uHead;out vec4 color;
void main(){
  float top=clamp((uHead.x-run.x)/(run.y-run.x),0.,1.);if(uHead.x<=run.x)discard;
  vec2 d=B-A;float t=clamp(dot(P-A,d)/max(dot(d,d),1e-3),0.,top);
  float back=uHead.x-mix(run.x,run.y,t),k=clamp(1.-back/max(uHead.y,.001),0.,1.);
  float r=length(P-A-d*t),w=wide*mix(.4,1.,k);
  float core=(1.-smoothstep(w-.75,w+.75,r))*pow(k,.95);
  float halo=(exp(-r/(3.2*uDpr))*.42+exp(-r/(11.*uDpr))*.2)*k*k*smoothstep(34.*uDpr,18.*uDpr,r);
  vec3 c=mix(GREEN*1.25,vec3(.93,1.,.955),smoothstep(.1,.68,k))*core+LIT*halo;
  color=vec4(c*uShow+grain(gl_FragCoord.xy),1);
}`,
];

function linkProgram(gl, [vsSrc, fsSrc]) {
  const prog = gl.createProgram();
  for (const [type, src] of [
    [gl.VERTEX_SHADER, vsSrc],
    [gl.FRAGMENT_SHADER, fsSrc],
  ]) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    gl.attachShader(prog, sh);
  }
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(prog) || 'shader link failed');
  }
  const uniforms = {};
  for (let i = 0; i < gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS); i++) {
    const { name } = gl.getActiveUniform(prog, i);
    uniforms[name] = gl.getUniformLocation(prog, name);
  }
  return { p: prog, u: uniforms };
}

function makeVAO(gl, specs, divisor) {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const buffers = specs.map(({ data, at, first }) => {
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
    const stride = at.reduce((a, b) => a + b, 0) * 4;
    let offset = 0;
    at.forEach((size, idx) => {
      gl.enableVertexAttribArray(first + idx);
      gl.vertexAttribPointer(first + idx, size, gl.FLOAT, false, stride, offset);
      gl.vertexAttribDivisor(first + idx, divisor);
      offset += size * 4;
    });
    return buf;
  });
  return { vao, buffers };
}

const smooth = (x) => {
  const c = Math.min(1, Math.max(0, x));
  return c * c * (3 - 2 * c);
};

export function startScene(canvas, getLayout, { phone, still, opening, labels }) {
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    powerPreference: 'low-power',
  });
  const rand = mulberry32(Date.now() & 65535);

  let width = 0;
  let height = 0;
  let dpr = Math.min(window.devicePixelRatio || 1, phone ? 1.75 : 2);
  let graph;
  let layout;
  let simTime = 40;
  let fadeIn = still || opening ? 1 : 0;
  let logoBlend = opening ? 1 : 0;
  let released = !opening;
  let leaveBlend = 0;
  let beams = [null, null];
  let nextBeamDelay = opening ? 0.5 : 0.4;
  let nodeHits;
  let edgeHits;

  const eye = [...BASE_EYE];
  const rot = new Float32Array(9);
  let yaw = 0;
  let pitch = BASE_PITCH;
  const pointerTarget = { x: 0, y: 0, on: 0 };
  const pointer = { x: 0, y: 0, on: 0, px: 0, py: 0 };
  const camFollow = { x: 0, y: 0 };
  const quietRect = [0, 0, 0, 0];
  const wordsRect = [0, 0, 0, 0];

  const boxToCenter = (b) => [b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2];
  const livePos = (idx) => {
    const p = graph.at.subarray(idx * 4, idx * 4 + 4);
    return [
      p[0] + 0.32 * Math.sin(simTime * 0.23 + p[3] * 6.3),
      p[1] + 0.32 * Math.sin(simTime * 0.19 + p[3] * 12.9),
      p[2] + 0.32 * Math.sin(simTime * 0.17 + p[3] * 18.1),
    ];
  };
  const project = (p) => {
    const dx = p[0] - eye[0];
    const dy = p[1] - eye[1];
    const dz = p[2] - eye[2];
    const rx = rot[0] * dx + rot[3] * dy + rot[6] * dz;
    const ry = rot[1] * dx + rot[4] * dy + rot[7] * dz;
    const rz = rot[2] * dx + rot[5] * dy + rot[8] * dz;
    const scale = (FOV_SCALE / Math.max(-rz, 0.5)) * (height / 2);
    return [width / 2 + rx * scale, height / 2 - ry * scale, -rz];
  };
  const updateRot = () => {
    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    rot.set([cy, sy * sp, sy * cp, 0, cp, -sp, -sy, cy * sp, cy * cp]);
  };

  let progs;
  let dotVao;
  let lineVao;
  let beamVaos = [];

  const spawnBeam = (slot, from, to) => {
    const path = findBeamPath(graph, from, to, rand);
    if (path.length < 4) return false;
    const way = [0];
    for (let i = 1; i < path.length; i++) {
      const a = livePos(path[i - 1]);
      const b = livePos(path[i]);
      way.push(way[i - 1] + Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]));
    }
    const length = way[way.length - 1];
    beams[slot] = { nodes: path, way, length, born: simTime, time: 0.7 + length / 10.5, next: 0 };
    if (gl) {
      const buf = new Float32Array((path.length - 1) * 10);
      for (let i = 1; i < path.length; i++) {
        buf.set(
          [
            ...graph.at.subarray(path[i - 1] * 4, path[i - 1] * 4 + 4),
            ...graph.at.subarray(path[i] * 4, path[i] * 4 + 4),
            way[i - 1],
            way[i],
          ],
          (i - 1) * 10,
        );
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, beamVaos[slot].buffers[0]);
      gl.bufferData(gl.ARRAY_BUFFER, buf, gl.DYNAMIC_DRAW);
    }
    return true;
  };

  const pickFarNode = (from, minPx) => {
    const [fx, fy] = project(livePos(from));
    const cands = graph.stage.filter((idx) => {
      const [px, py] = project(livePos(idx));
      return Math.hypot(px - fx, py - fy) > minPx;
    });
    return cands.length ? cands[Math.floor(rand() * cands.length)] : -1;
  };

  const beamHead = (beam) => {
    const t = Math.min(1, (simTime - beam.born) / beam.time);
    return beam.length * (0.45 * t + 0.55 * smooth(t));
  };

  const markHit = (idx) => {
    nodeHits[idx] = simTime;
    graph.edges.forEach(([a, b], edgeIdx) => {
      if (a === idx) edgeHits[edgeIdx * 2] = simTime;
      if (b === idx) edgeHits[edgeIdx * 2 + 1] = simTime;
    });
    if (gl) {
      gl.bindBuffer(gl.ARRAY_BUFFER, dotVao.buffers[3]);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, nodeHits);
      gl.bindBuffer(gl.ARRAY_BUFFER, lineVao.buffers[1]);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, edgeHits);
    }
  };

  const rebuildBuffers = () => {
    layout = getLayout();
    graph = buildGraph(width, height, layout.stage, phone);
    const count = graph.size.length;
    nodeHits = new Float32Array(count).fill(-99);
    edgeHits = new Float32Array(graph.edges.length * 2).fill(-99);
    beams = [null, null];
    quietRect.splice(0, 4, ...boxToCenter(layout.quiet));
    wordsRect.splice(0, 4, ...boxToCenter(layout.words));
    if (!gl) return;
    const kinds = new Float32Array(count);
    kinds[0] = 1;
    dotVao = makeVAO(
      gl,
      [
        { data: graph.at, at: [4], first: 0 },
        { data: graph.logo, at: [2], first: 1 },
        { data: graph.size, at: [1], first: 2 },
        { data: nodeHits, at: [1], first: 3 },
        { data: kinds, at: [1], first: 4 },
      ],
      0,
    );
    const lineData = new Float32Array(graph.edges.length * 9);
    graph.edges.forEach(([a, b, light], idx) => {
      lineData.set(
        [...graph.at.subarray(a * 4, a * 4 + 4), ...graph.at.subarray(b * 4, b * 4 + 4), light],
        idx * 9,
      );
    });
    lineVao = makeVAO(
      gl,
      [
        { data: lineData, at: [4, 4, 1], first: 0 },
        { data: edgeHits, at: [2], first: 3 },
      ],
      1,
    );
    beamVaos = [0, 1].map(() => makeVAO(gl, [{ data: new Float32Array(10), at: [4, 4, 2], first: 0 }], 1));
  };

  const resizeCanvas = () => {
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  };

  const draw2DFallback = () => {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, width, height);
    ctx.globalCompositeOperation = 'lighter';
    const projected = Array.from({ length: graph.size.length }, (_, idx) => project(livePos(idx)));
    const boxFade = (px, py, rect) =>
      smooth(Math.hypot(Math.max(Math.abs(px - rect[0]) - rect[2], 0), Math.max(Math.abs(py - rect[1]) - rect[3], 0)) / 150);
    const quietAt = (px, py) => (0.1 + 0.9 * boxFade(px, py, quietRect)) * (0.7 + 0.3 * boxFade(px, py, wordsRect));

    ctx.lineWidth = 0.8;
    for (const [a, b, light] of graph.edges) {
      const pa = projected[a];
      const pb = projected[b];
      if (pa[2] < 3 || pb[2] < 3) continue;
      const depth = (pa[2] + pb[2]) / 2;
      const alpha =
        light * (0.055 + 0.13 * smooth((FAR_DEPTH - depth) / (FAR_DEPTH - 8)) ** 1.6) * quietAt((pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2);
      ctx.strokeStyle = `rgba(214,235,223,${alpha})`;
      ctx.beginPath();
      ctx.moveTo(pa[0], pa[1]);
      ctx.lineTo(pb[0], pb[1]);
      ctx.stroke();
    }
    projected.forEach(([px, py, pz], idx) => {
      if (pz < 2) return;
      const rad = (Math.min(38, Math.max(13, 640 / pz)) * graph.size[idx]) / 2;
      const grad = ctx.createRadialGradient(px, py, 0, px, py, rad);
      const bright =
        (0.16 + 0.62 * smooth((FAR_DEPTH - pz) / (FAR_DEPTH - 9)) ** 1.5) *
        (0.62 + 0.63 * smooth((graph.size[idx] - 0.6) / 0.7)) *
        quietAt(px, py);
      const rgb = idx ? '214,235,223' : '46,196,111';
      for (const [stop, mult] of [
        [0, 1],
        [0.12, 0.88],
        [0.22, 0.42],
        [0.36, 0.15],
        [0.65, 0.03],
        [1, 0],
      ]) {
        grad.addColorStop(stop, `rgba(${rgb},${bright * mult})`);
      }
      ctx.fillStyle = grad;
      ctx.fillRect(px - rad, py - rad, rad * 2, rad * 2);
    });
    ctx.globalCompositeOperation = 'source-over';
  };

  const render = () => {
    labels.forEach((el, idx) => {
      const age = simTime - nodeHits[idx];
      const [px, py] = project(livePos(idx));
      el.style.opacity = String(smooth(age * 3) * (1 - smooth((age - 3.4) / 1.2)) * (1 - smooth(leaveBlend * 3)));
      el.style.transform = `translate3d(${px.toFixed(1)}px,${py.toFixed(1)}px,0)`;
    });

    if (!gl) {
      draw2DFallback();
      return;
    }

    const cw = canvas.width;
    const ch = canvas.height;
    gl.viewport(0, 0, cw, ch);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);

    const bindCommon = ({ p, u }) => {
      gl.useProgram(p);
      gl.uniform2f(u.uRes, cw, ch);
      gl.uniform3f(u.uEye, eye[0], eye[1], eye[2]);
      gl.uniformMatrix3fv(u.uRot, false, rot);
      gl.uniform1f(u.uT, simTime);
      gl.uniform1f(u.uDpr, dpr);
      gl.uniform1f(u.uShow, smooth(fadeIn));
      gl.uniform1f(u.uLogo, logoBlend);
      gl.uniform4f(u.uQuiet, quietRect[0] * dpr, ch - quietRect[1] * dpr, quietRect[2] * dpr, quietRect[3] * dpr);
      gl.uniform4f(u.uWords, wordsRect[0] * dpr, ch - wordsRect[1] * dpr, wordsRect[2] * dpr, wordsRect[3] * dpr);
      gl.uniform3f(u.uPoint, pointer.px * dpr, ch - pointer.py * dpr, pointer.on);
      return u;
    };

    gl.blendEquation(gl.FUNC_ADD);
    bindCommon(progs.line);
    gl.bindVertexArray(lineVao.vao);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, graph.edges.length);

    const dotU = bindCommon(progs.dot);
    const mark = layout.logo;
    gl.uniform4f(
      dotU.uMark,
      (mark.x + mark.w / 2) * dpr,
      ch - (mark.y + mark.h / 2) * dpr,
      (mark.w / 228) * dpr,
      phone ? 6 : 4.6,
    );
    gl.bindVertexArray(dotVao.vao);
    gl.drawArrays(gl.POINTS, 0, graph.size.length);

    gl.blendEquation(gl.MAX);
    const beamU = bindCommon(progs.beam);
    beams.forEach((beam, slot) => {
      if (!beam) return;
      const tailFade = Math.max(0, simTime - beam.born - beam.time);
      gl.uniform2f(beamU.uHead, beamHead(beam), BEAM_TAIL * (phone ? 0.75 : 1) * (1 - smooth(tailFade / 0.9)));
      gl.bindVertexArray(beamVaos[slot].vao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, beam.nodes.length - 1);
    });
  };

  const step = (dt) => {
    simTime += dt;
    fadeIn = Math.min(1, fadeIn + dt / 1.4);
    if (released && logoBlend > 0) logoBlend = Math.max(0, logoBlend - dt / 1.5);
    if (leaveBlend) leaveBlend = Math.min(1, leaveBlend + dt / 0.9);

    const damp = (cur, tgt, rate) => cur + (tgt - cur) * (1 - Math.exp(-dt * rate));
    pointer.x = damp(pointer.x, pointerTarget.x, 2.4);
    pointer.y = damp(pointer.y, pointerTarget.y, 2.4);
    pointer.on = damp(pointer.on, pointerTarget.on * (1 - logoBlend), 4);

    const lead = beams[0] ?? beams[1];
    let fx = 0;
    let fy = 0;
    if (lead) {
      const head = beamHead(lead);
      const seg = Math.max(1, lead.way.findIndex((w) => w >= head));
      const [px, py] = project(livePos(lead.nodes[seg]));
      fx = (px / width) * 2 - 1;
      fy = (py / height) * 2 - 1;
    }
    camFollow.x = damp(camFollow.x, fx, 0.7);
    camFollow.y = damp(camFollow.y, fy, 0.7);

    yaw = 0.045 * Math.sin(simTime * 0.071) - pointer.x * 0.05 - camFollow.x * 0.03;
    pitch = BASE_PITCH + 0.014 * Math.sin(simTime * 0.093) - pointer.y * 0.026 - camFollow.y * 0.012;
    eye[0] = 1.5 * Math.sin(simTime * 0.055) + pointer.x * 1.5;
    eye[1] = BASE_EYE[1] + 0.5 * Math.sin(simTime * 0.067) - pointer.y * 0.7;
    eye[2] = BASE_EYE[2] + 1.6 * Math.sin(simTime * 0.049) - 9 * leaveBlend * leaveBlend + 8 * smooth(logoBlend);
    updateRot();

    if (Math.floor(simTime * 4) !== Math.floor((simTime - dt) * 4)) layout = getLayout();
    boxToCenter(layout.quiet).forEach((v, i) => {
      quietRect[i] = damp(quietRect[i], v, 6);
    });
    boxToCenter(layout.words).forEach((v, i) => {
      wordsRect[i] = damp(wordsRect[i], v, 6);
    });

    beams.forEach((beam, slot) => {
      if (!beam) return;
      const head = beamHead(beam);
      while (beam.next < beam.nodes.length && beam.way[beam.next] <= head + 0.01) {
        markHit(beam.nodes[beam.next++]);
      }
      if (simTime > beam.born + beam.time + 1) beams[slot] = null;
    });

    if (logoBlend < 0.35 && !leaveBlend && (nextBeamDelay -= dt) < 0) {
      const slot = beams[0] ? 1 : 0;
      const start = rand() < 0.6 ? 0 : Math.floor(rand() * graph.stage.length);
      const end = rand() < 0.35 ? 1 + Math.floor(rand() * 2) : pickFarNode(start, layout.stage.w * 0.36);
      const reverse = rand() < 0.4;
      nextBeamDelay =
        !beams[slot] && end >= 0 && end !== start && spawnBeam(slot, reverse ? end : start, reverse ? start : end)
          ? !phone && slot === 0 && rand() < 0.35
            ? 1.1 + rand()
            : beams[slot].time + 1 + rand() * 1.6
          : 0.1;
    }
  };

  let rafId = 0;
  let lastFrame = 0;
  let frameSum = 0;
  let frameCount = 0;

  const loop = (ts) => {
    rafId = requestAnimationFrame(loop);
    const delta = lastFrame ? ts - lastFrame : 16;
    lastFrame = ts;
    step(Math.min(delta, 50) / 1000);
    render();
    if (++frameCount > 20) frameSum += delta;
    if (frameCount === 65) {
      if (frameSum / 45 > 22 && dpr > 1) {
        dpr = Math.max(1, dpr * 0.72);
        resizeCanvas();
      }
      frameCount = 20;
      frameSum = 0;
    }
  };

  const syncVisibility = () => {
    cancelAnimationFrame(rafId);
    lastFrame = 0;
    if (!document.hidden && !still && gl) rafId = requestAnimationFrame(loop);
  };

  const drawStatic = () => {
    simTime = 40;
    updateRot();
    if (spawnBeam(0, 1, 2) || spawnBeam(0, 0, 2)) {
      const b = beams[0];
      simTime = b.born + b.time * 0.62;
      const head = beamHead(b);
      b.nodes.forEach((id, i) => {
        if (b.way[i] <= head) markHit(id);
      });
      nodeHits[0] = simTime - 1.2;
    }
    fadeIn = 1;
    logoBlend = 0;
    render();
  };

  const init = () => {
    if (gl) {
      progs = {
        line: linkProgram(gl, LINE_SHADERS),
        dot: linkProgram(gl, DOT_SHADERS),
        beam: linkProgram(gl, BEAM_SHADERS),
      };
    }
    resizeCanvas();
    updateRot();
    rebuildBuffers();
    if (still || !gl) drawStatic();
    else {
      step(0);
      render();
      syncVisibility();
    }
  };

  const onMove = (e) => {
    if (e.pointerType === 'mouse') {
      pointerTarget.x = (e.clientX / width) * 2 - 1;
      pointerTarget.y = (e.clientY / height) * 2 - 1;
      pointerTarget.on = 1;
      pointer.px = e.clientX;
      pointer.py = e.clientY;
    }
  };
  const onLeave = () => {
    pointerTarget.x = 0;
    pointerTarget.y = 0;
    pointerTarget.on = 0;
  };
  const onContextLost = (e) => {
    e.preventDefault();
    cancelAnimationFrame(rafId);
  };

  let resizeTimer = 0;
  const ro = new ResizeObserver(() => {
    if (canvas.clientWidth === width && canvas.clientHeight === height) return;
    clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      resizeCanvas();
      updateRot();
      rebuildBuffers();
      if (still || !gl) drawStatic();
      else render();
    }, 120);
  });

  init();
  ro.observe(canvas);
  window.addEventListener('pointermove', onMove, { passive: true });
  document.documentElement.addEventListener('pointerleave', onLeave);
  document.addEventListener('visibilitychange', syncVisibility);
  canvas.addEventListener('webglcontextlost', onContextLost);
  canvas.addEventListener('webglcontextrestored', init);

  return {
    release: () => {
      released = true;
    },
    leave: () => {
      released = true;
      leaveBlend = 0.001;
    },
    stop: () => {
      cancelAnimationFrame(rafId);
      clearTimeout(resizeTimer);
      ro.disconnect();
      window.removeEventListener('pointermove', onMove);
      document.documentElement.removeEventListener('pointerleave', onLeave);
      document.removeEventListener('visibilitychange', syncVisibility);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', init);
    },
  };
}
