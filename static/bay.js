import * as THREE from "./vendor/three.module.min.js";

// 浅湾：岸在左下，水向右上逐渐变深。水面先渲染一遍不含水的场景（颜色 + 深度），
// 再用屏幕空间折射、按水层厚度的吸收与散射、菲涅尔天空反射合成水面。
// 水下物件的材质另外叠加焦散和日光穿过水层的衰减。

const RIPPLE_SLOTS = 10;
const TAP_SLOTS = 8;
const SUN = new THREE.Vector3(-5, 8.2, 5.2).normalize();
const ABSORB = new THREE.Vector3(0.73, 0.29, 0.20);
const SUN_FALLOFF = new THREE.Vector3(0.36, 0.1, 0.085);

const color = hex => new THREE.Color(hex);
const palette = {
    skyTop: color("#80b6dc"), skyHorizon: color("#dfecea"), skyGround: color("#8f9f80"),
    scatter: color("#104f65"), haze: color("#cfe2df"), sun: color("#fff1d9"),
};

const shared = {
    bayTime: { value: 0 },
    bayRipples: { value: Array.from({ length: RIPPLE_SLOTS }, () => new THREE.Vector4(0, 0, -100, 0)) },
    baySun: { value: SUN },
    baySunFalloff: { value: SUN_FALLOFF },
};

const commonGLSL = `
#define RIPPLE_SLOTS ${RIPPLE_SLOTS}
uniform float bayTime;
uniform vec4 bayRipples[RIPPLE_SLOTS];
float bayHash(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}
vec2 bayHash2(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.xx + p3.yz) * p3.zy);
}
float bayNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(bayHash(i), bayHash(i + vec2(1.0, 0.0)), u.x),
               mix(bayHash(i + vec2(0.0, 1.0)), bayHash(i + vec2(1.0, 1.0)), u.x), u.y);
}
// 每个涟漪是一圈向外扩散、逐渐变宽变弱的波包。返回高度、斜率 (x, z) 和曲率。
vec4 bayRippleField(vec2 p) {
    vec4 sum = vec4(0.0);
    for (int i = 0; i < RIPPLE_SLOTS; i++) {
        vec4 r = bayRipples[i];
        float age = bayTime - r.z;
        if (age <= 0.0 || age > 4.5) continue;
        vec2 d = p - r.xy;
        float dist = length(d) + 1e-4;
        float front = age * 0.82;
        float width = 0.13 + age * 0.13;
        float x = (dist - front) / width;
        if (abs(x) > 3.0) continue;
        float envelope = exp(-x * x - age * 0.55) * r.w / sqrt(1.0 + dist * 1.5);
        envelope *= smoothstep(0.0, 0.12, age);
        float k = 17.0 / (1.0 + age * 0.3);
        float phase = (dist - front) * k;
        float s = sin(phase);
        sum.x += envelope * s;
        sum.yz += envelope * k * cos(phase) * d / dist;
        sum.w -= envelope * k * k * s;
    }
    return sum;
}`;

const causticsGLSL = `
float bayCells(vec2 p, float t) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    float d1 = 8.0;
    float d2 = 8.0;
    for (int y = -1; y <= 1; y++) {
        for (int x = -1; x <= 1; x++) {
            vec2 g = vec2(float(x), float(y));
            vec2 o = bayHash2(i + g);
            o = 0.5 + 0.42 * sin(t * (0.45 + 0.35 * o) + 6.2831 * o);
            vec2 r = g + o - f;
            float d = dot(r, r);
            if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) { d2 = d; }
        }
    }
    return sqrt(d2) - sqrt(d1);
}
// 两层扭曲的 Voronoi 边缘叠成细碎的光网，再用低频噪声分出明暗片区，避免整齐网格。
float bayCaustics(vec2 p, float t) {
    vec2 warp = vec2(bayNoise(p * 0.55 + t * 0.06), bayNoise(p * 0.55 - t * 0.05 + 7.3)) - 0.5;
    vec2 q = p + warp * 0.9;
    float a = 1.0 - smoothstep(0.0, 0.17, bayCells(q * 1.25, t * 0.9));
    float b = 1.0 - smoothstep(0.0, 0.13, bayCells(q * 2.05 + 3.7, t * 1.15));
    float patches = smoothstep(0.2, 0.85, bayNoise(p * 0.28 + vec2(t * 0.015, 0.0)));
    return (a * 0.55 + b * 0.35 + a * b * 0.9) * (0.35 + 0.8 * patches);
}`;

// 给标准材质加上水下光照：日光随深度衰减、海底焦散、涟漪带来的光斑。
function soak(material, { key = "", vertex = "", sand = false, blades = false } = {}) {
    material.onBeforeCompile = shader => {
        Object.assign(shader.uniforms, shared);
        shader.vertexShader = `varying vec3 vBayWorld;\nuniform float bayTime;\n${shader.vertexShader}`
            .replace("#include <begin_vertex>", `#include <begin_vertex>\n${vertex}`)
            .replace("#include <project_vertex>", `#include <project_vertex>
                vec4 bayWorld = vec4(transformed, 1.0);
                #ifdef USE_INSTANCING
                    bayWorld = instanceMatrix * bayWorld;
                #endif
                vBayWorld = (modelMatrix * bayWorld).xyz;`);
        let fragment = `varying vec3 vBayWorld;\nuniform vec3 baySun;\nuniform vec3 baySunFalloff;\n${commonGLSL}\n${causticsGLSL}\n${shader.fragmentShader}`;
        if (sand) {
            fragment = fragment.replace("#include <color_fragment>", `#include <color_fragment>
                float bayUnder = smoothstep(0.0, 0.25, -vBayWorld.y);
                vec2 sp = vBayWorld.xz;
                float marks = sin(dot(sp, vec2(0.62, -0.78)) * 15.0 + bayNoise(sp * 1.3) * 5.0);
                float footprint = length(fwidth(sp));
                float grain = (bayNoise(sp * 55.0) - 0.5) * (1.0 - smoothstep(0.008, 0.04, footprint));
                float sediment = bayNoise(sp * 3.4) - 0.5;
                diffuseColor.rgb *= 1.0 + bayUnder * marks * 0.085 + grain * 0.19 + sediment * 0.19;`);
        }
        if (blades) {
            fragment = fragment.replace("#include <normal_fragment_begin>", `#include <normal_fragment_begin>
                normal = normalize(mix(normal, normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz), 0.6));`);
        }
        shader.fragmentShader = fragment.replace("#include <lights_fragment_end>", `#include <lights_fragment_end>
            float bayDepth = -vBayWorld.y;
            if (bayDepth > 0.0) {
                vec3 sunPath = exp(-baySunFalloff * bayDepth / baySun.y);
                vec2 lightPos = vBayWorld.xz + baySun.xz / baySun.y * bayDepth * 0.35;
                float focus = smoothstep(0.02, 0.3, bayDepth) * (0.2 + 0.8 * exp(-bayDepth * 0.75));
                vec4 bayRipple = bayRippleField(lightPos);
                float light = 0.7 + bayCaustics(lightPos, bayTime) * 0.95 * focus + bayRipple.w * 0.04 * focus;
                reflectedLight.directDiffuse *= sunPath * max(light, 0.25);
                reflectedLight.directSpecular *= sunPath * 0.4;
                reflectedLight.indirectDiffuse *= mix(vec3(1.0), vec3(0.58, 0.84, 0.86), smoothstep(0.0, 1.6, bayDepth));
            }`);
    };
    material.customProgramCacheKey = () => `bay-${key}-${sand}-${blades}`;
    return material;
}

const swayVertex = (amount, speed) => `
    float bayBend = position.y * position.y;
    vec3 bayRoot = vec3(0.0);
    #ifdef USE_INSTANCING
        bayRoot = instanceMatrix[3].xyz;
    #endif
    float bayPhase = bayTime * ${speed.toFixed(2)} + bayRoot.x * 1.7 + bayRoot.z * 1.3;
    transformed.x += (sin(bayPhase) + 0.35 * sin(bayPhase * 2.3 + 1.0)) * ${amount.toFixed(3)} * bayBend;
    transformed.z += cos(bayPhase * 0.8 + 0.7) * ${(amount * 0.55).toFixed(3)} * bayBend;`;

function standard(hex, options = {}) {
    return new THREE.MeshStandardMaterial({ color: hex, roughness: 0.85, ...options });
}

function seeded(seed) {
    return () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 4294967296;
    };
}

function hash3(x, y, z) {
    let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 1274126177);
    h = Math.imul(h ^ (h >>> 13), 1103515245);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function noise3(x, y, z) {
    const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
    const fx = x - ix, fy = y - iy, fz = z - iz;
    const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy), sz = fz * fz * (3 - 2 * fz);
    const lerp = (a, b, t) => a + (b - a) * t;
    const plane = dz => lerp(
        lerp(hash3(ix, iy, iz + dz), hash3(ix + 1, iy, iz + dz), sx),
        lerp(hash3(ix, iy + 1, iz + dz), hash3(ix + 1, iy + 1, iz + dz), sx), sy);
    return lerp(plane(0), plane(1), sz) * 2 - 1;
}

const fbm = (x, z) => noise3(x, 0.5, z) * 0.55 + noise3(x * 2.1, 3.5, z * 2.1) * 0.3 + noise3(x * 4.3, 7.5, z * 4.3) * 0.15;
const smooth = (a, b, x) => {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
};

// 岸线坐标：d 为离岸距离（正值在水里），t 沿岸线。
const shoreLine = t => -3 + 0.55 * Math.sin(t * 0.42 + 0.6) + 0.22 * Math.sin(t * 1.07 + 2) + 0.1 * Math.sin(t * 2.3);
function toShore(x, z) {
    const t = 0.83 * x + 0.56 * z;
    return { d: 0.56 * x - 0.83 * z - shoreLine(t), t };
}
function fromShore(t, d) {
    const q = shoreLine(t) + d;
    return [0.56 * q + 0.83 * t, -0.83 * q + 0.56 * t];
}
function groundHeight(x, z) {
    const { d } = toShore(x, z);
    const n = fbm(x * 0.32 + 3.1, z * 0.32 - 1.7);
    if (d >= 0) {
        const s = 1 - Math.exp(-d * 0.3);
        return 0.04 - 2.5 * s ** 1.5 + n * 0.17 * smooth(0.5, 3, d);
    }
    const e = -d;
    return 0.04 + 0.07 * e + 0.32 * (1 - Math.exp(-e * 0.55)) + n * 0.15 * smooth(0.3, 2.5, e);
}

function smoothNormals(geometry) {
    geometry.computeVertexNormals();
    const position = geometry.attributes.position;
    const normal = geometry.attributes.normal;
    const sums = new Map();
    const keyOf = i => `${position.getX(i).toFixed(4)},${position.getY(i).toFixed(4)},${position.getZ(i).toFixed(4)}`;
    for (let i = 0; i < position.count; i++) {
        const key = keyOf(i);
        const sum = sums.get(key) ?? new THREE.Vector3();
        sum.x += normal.getX(i); sum.y += normal.getY(i); sum.z += normal.getZ(i);
        sums.set(key, sum);
    }
    for (let i = 0; i < position.count; i++) {
        const n = sums.get(keyOf(i)).clone().normalize();
        normal.setXYZ(i, n.x, n.y, n.z);
    }
    return geometry;
}

function rockGeometry(seed, detail = 3) {
    const random = seeded(seed);
    const geometry = new THREE.IcosahedronGeometry(1, detail);
    const position = geometry.attributes.position;
    const offset = [random() * 20, random() * 20, random() * 20];
    const stretch = [0.95 + random() * 0.45, 0.55 + random() * 0.3, 0.8 + random() * 0.35];
    const cuts = Array.from({ length: 3 }, () => {
        const n = new THREE.Vector3(random() - 0.5, random() * 0.8, random() - 0.5).normalize();
        return { n, c: 0.72 + random() * 0.15 };
    });
    const v = new THREE.Vector3();
    const shades = [];
    for (let i = 0; i < position.count; i++) {
        v.fromBufferAttribute(position, i).normalize();
        const bump = noise3(v.x * 1.5 + offset[0], v.y * 1.5 + offset[1], v.z * 1.5 + offset[2]);
        const fine = noise3(v.x * 4.2 + offset[1], v.y * 4.2 + offset[2], v.z * 4.2 + offset[0]);
        v.multiplyScalar(1 + bump * 0.2 + fine * 0.05);
        for (const { n, c } of cuts) {
            const over = v.dot(n) - c;
            if (over > 0) v.addScaledVector(n, -over * 0.85);
        }
        if (v.y < -0.3) v.y = -0.3 + (v.y + 0.3) * 0.35;
        v.set(v.x * stretch[0], v.y * stretch[1], v.z * stretch[2]);
        position.setXYZ(i, v.x, v.y, v.z);
        const shade = 0.78 + fine * 0.14 + Math.max(0, v.y) * 0.18;
        shades.push(shade, shade, shade * 0.97);
    }
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(shades, 3));
    return smoothNormals(geometry);
}

function bladeGeometry(segments = 5, curl = 0.18) {
    const geometry = new THREE.PlaneGeometry(1, 1, 1, segments);
    geometry.translate(0, 0.5, 0);
    const position = geometry.attributes.position;
    for (let i = 0; i < position.count; i++) {
        const y = position.getY(i);
        position.setX(i, position.getX(i) * (1 - y) ** 0.8);
        position.setZ(i, y * y * curl);
    }
    geometry.computeVertexNormals();
    return geometry;
}

function mergeGeometries(parts) {
    const positions = [], normals = [], colors = [], indices = [];
    let offset = 0;
    for (const { geometry, tint } of parts) {
        const g = geometry;
        const p = g.attributes.position, n = g.attributes.normal;
        for (let i = 0; i < p.count; i++) {
            positions.push(p.getX(i), p.getY(i), p.getZ(i));
            normals.push(n.getX(i), n.getY(i), n.getZ(i));
            const c = typeof tint === "function" ? tint(p.getX(i), p.getY(i), p.getZ(i)) : tint;
            colors.push(c.r, c.g, c.b);
        }
        if (g.index) for (const i of g.index.array) indices.push(i + offset);
        else for (let i = 0; i < p.count; i++) indices.push(i + offset);
        offset += p.count;
    }
    const merged = new THREE.BufferGeometry();
    merged.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    merged.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
    merged.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    merged.setIndex(indices);
    return merged;
}

function instanced(geometry, material, items, { cast = false, receive = true } = {}) {
    const mesh = new THREE.InstancedMesh(geometry, material, items.length);
    const dummy = new THREE.Object3D();
    items.forEach((item, index) => {
        dummy.position.copy(item.position);
        dummy.rotation.copy(item.rotation ?? new THREE.Euler());
        dummy.scale.copy(item.scale ?? new THREE.Vector3(1, 1, 1));
        dummy.updateMatrix();
        mesh.setMatrixAt(index, dummy.matrix);
        if (item.color) mesh.setColorAt(index, item.color);
    });
    mesh.castShadow = cast;
    mesh.receiveShadow = receive;
    return mesh;
}

function skyEnvironment(renderer) {
    const sky = new THREE.Scene();
    const geometry = new THREE.SphereGeometry(10, 32, 16);
    const material = new THREE.ShaderMaterial({
        side: THREE.BackSide,
        depthWrite: false,
        uniforms: {
            top: { value: palette.skyTop }, horizon: { value: palette.skyHorizon },
            ground: { value: palette.skyGround }, sun: { value: SUN },
        },
        vertexShader: `varying vec3 vDir; void main() { vDir = position;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
        fragmentShader: `varying vec3 vDir; uniform vec3 top, horizon, ground, sun;
            void main() {
                vec3 d = normalize(vDir);
                vec3 c = d.y > 0.0 ? mix(horizon, top, pow(d.y, 0.5)) : mix(horizon, ground, pow(-d.y, 0.35));
                c += vec3(1.0, 0.92, 0.78) * pow(max(dot(d, sun), 0.0), 6.0) * 0.6;
                gl_FragColor = vec4(c, 1.0);
            }`,
    });
    sky.add(new THREE.Mesh(geometry, material));
    const pmrem = new THREE.PMREMGenerator(renderer);
    const texture = pmrem.fromScene(sky, 0.02).texture;
    pmrem.dispose();
    geometry.dispose();
    material.dispose();
    return texture;
}

function terrain(compact, rocks) {
    const segments = compact ? 170 : 230;
    const geometry = new THREE.PlaneGeometry(2, 2, segments, segments);
    geometry.rotateX(-Math.PI / 2);
    const position = geometry.attributes.position;
    const warp = u => 19 * (0.42 * u + 0.58 * u * u * u);
    const tones = {
        dry: color("#d9c497"), wet: color("#ab9068"), grass: color("#7c9a4c"), moss: color("#5b7a3a"),
        soil: color("#94845a"), sand: color("#e6d6aa"), silt: color("#a4ad80"), weed: color("#6f8a52"),
    };
    const colors = [];
    const c = new THREE.Color();
    for (let i = 0; i < position.count; i++) {
        const x = 0.9 + warp(position.getX(i));
        const z = -0.4 + warp(position.getZ(i));
        const y = groundHeight(x, z);
        position.setXYZ(i, x, y, z);
        const { d } = toShore(x, z);
        const patch = fbm(x * 0.6 - 4.2, z * 0.6 + 2.6);
        if (d < 0) {
            const e = -d;
            c.copy(tones.dry).lerp(tones.soil, smooth(0.2, 0.8, patch * 0.5 + 0.5) * 0.35);
            c.lerp(tones.wet, 1 - smooth(0.0, 0.55, e));
            const grass = smooth(0.85, 1.7, e + patch * 0.9);
            c.lerp(patch > 0.05 ? tones.moss : tones.grass, grass * 0.92);
        } else {
            c.copy(tones.wet).lerp(tones.sand, smooth(0.0, 0.45, d));
            c.lerp(tones.silt, smooth(1.2, 7, d));
            c.lerp(tones.weed, smooth(0.25, 0.7, patch) * smooth(0.8, 2.6, d) * 0.55);
        }
        let occlusion = 1;
        for (const rock of rocks) {
            const dist = Math.hypot(x - rock.x, z - rock.z);
            const fall = Math.max(0, dist - rock.radius * 0.55) / (rock.radius * 0.75);
            occlusion *= 1 - 0.45 * Math.exp(-fall * fall);
        }
        c.multiplyScalar(occlusion);
        colors.push(c.r, c.g, c.b);
    }
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, soak(standard(0xffffff, { vertexColors: true, roughness: 0.96 }),
        { key: "ground", sand: true }));
    mesh.receiveShadow = true;
    return mesh;
}

function hullShape() {
    const length = 2.7;
    const width = u => 0.62 * (1 - 0.22 * u * u - 0.78 * Math.max(0, u) ** 2.4);
    const top = u => 0.33 + 0.07 * u * u + 0.08 * Math.max(0, u) ** 2;
    const keel = u => -0.16 + 0.1 * u * u + 0.1 * Math.max(0, u) ** 3;
    const point = (u, a) => {
        const w = width(u);
        return new THREE.Vector3(Math.sign(a) * w * Math.sin(Math.abs(a)) ** 0.75,
            keel(u) + (top(u) - keel(u)) * (1 - Math.cos(a)), u * length / 2);
    };
    // 船舷内侧在某个高度的半宽，用来摆座板。
    const halfWidthAt = (u, y) => {
        const a = Math.acos(1 - (y - keel(u)) / (top(u) - keel(u)));
        return width(u) * Math.sin(a) ** 0.75;
    };
    return { length, top, keel, point, halfWidthAt };
}

function wood(hex, acrossGrain, options) {
    const material = standard(hex, options);
    material.onBeforeCompile = shader => {
        shader.vertexShader = `varying vec3 vTimber;
            ${shader.vertexShader}`.replace("#include <begin_vertex>", "#include <begin_vertex>\nvTimber = position;");
        shader.fragmentShader = `varying vec3 vTimber;
            ${commonGLSL}
            ${shader.fragmentShader}`.replace("#include <color_fragment>", `#include <color_fragment>
                vec2 timber = vec2(${acrossGrain ? "vTimber.x" : "vTimber.z"},
                    ${acrossGrain ? "vTimber.z" : "vTimber.x"} + vTimber.y * 0.6);
                float fibers = timber.y * 112.0 + bayNoise(timber * vec2(5.0, 15.0)) * 5.0;
                float variation = bayNoise(timber * vec2(3.0, 34.0));
                float detail = (1.0 - smoothstep(0.3, 2.5, fwidth(fibers))) * sin(fibers);
                diffuseColor.rgb *= 0.84 + variation * 0.24 + detail * 0.075;`);
    };
    material.customProgramCacheKey = () => `bay-wood-${acrossGrain}`;
    return material;
}

function rower(seatY) {
    const group = new THREE.Group();
    group.position.y = seatY;
    const sphere = new THREE.SphereGeometry(1, 20, 14);
    const unitCylinder = new THREE.CylinderGeometry(1, 1, 1, 10);
    const skin = standard(0xf5b283);
    const hair = standard(0x392530);
    const eyes = standard(0x201d28);
    const white = standard(0xfff3d6);
    const jacket = standard(0xdc6345);
    const trousers = standard(0x294e65);
    const straw = standard(0xf3c579);
    const strap = standard(0x437681);
    const blade = standard(0x397d77);
    const shaft = wood(0xc99460, false, { roughness: 0.76 });

    function oval(material, x, y, z, sx, sy, sz) {
        const mesh = new THREE.Mesh(sphere, material);
        mesh.position.set(x, y, z);
        mesh.scale.set(sx, sy, sz);
        group.add(mesh);
        return mesh;
    }

    oval(jacket, 0, 0.23, 0, 0.2, 0.24, 0.14);
    oval(white, 0, 0.38, 0.085, 0.13, 0.055, 0.092);
    oval(skin, 0, 0.58, 0.03, 0.17, 0.18, 0.145);
    oval(hair, 0, 0.655, -0.025, 0.179, 0.126, 0.151);
    oval(straw, 0, 0.733, 0.006, 0.238, 0.028, 0.205);
    oval(straw, 0, 0.777, 0.006, 0.145, 0.085, 0.131);
    oval(strap, 0, 0.746, 0.006, 0.151, 0.02, 0.137);
    oval(skin, 0, 0.563, 0.173, 0.029, 0.026, 0.022);
    oval(hair, 0, 0.514, 0.158, 0.03, 0.009, 0.01);
    const up = new THREE.Vector3(0, 1, 0);
    const axis = new THREE.Vector3();
    const tipOffset = new THREE.Vector3(0, 1.12, 0);
    const gripOffset = new THREE.Vector3(0, -0.33, 0);
    const contact = new THREE.Vector3();

    function fit(mesh, from, to, radius) {
        axis.subVectors(to, from);
        mesh.position.copy(from).lerp(to, 0.5);
        mesh.scale.set(radius, axis.length(), radius);
        mesh.quaternion.setFromUnitVectors(up, axis.normalize());
    }

    const arms = [-1, 1].map(side => {
        oval(skin, side * 0.166, 0.566, 0.034, 0.031, 0.041, 0.032);
        oval(white, side * 0.068, 0.596, 0.158, 0.041, 0.047, 0.018);
        oval(eyes, side * 0.064, 0.594, 0.173, 0.023, 0.033, 0.014);
        oval(white, side * 0.064 - 0.008, 0.607, 0.184, 0.01, 0.012, 0.005);
        oval(trousers, side * 0.105, 0.055, 0.18, 0.088, 0.071, 0.22);
        oval(hair, side * 0.105, -0.096, 0.39, 0.069, 0.054, 0.115);

        const upper = new THREE.Mesh(unitCylinder, jacket);
        const forearm = new THREE.Mesh(unitCylinder, jacket);
        const hand = oval(skin, 0, 0, 0, 0.047, 0.045, 0.049);
        const oar = new THREE.Group();
        oar.position.set(side * 0.47, 0.12, 0.22);
        const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.02, 1.31, 9), shaft);
        pole.position.y = 0.32;
        const paddle = new THREE.Mesh(sphere, blade);
        paddle.position.y = 0.96;
        paddle.scale.set(0.10, 0.23, 0.023);
        oar.add(pole, paddle);
        group.add(upper, forearm, oar);
        return { side, upper, forearm, hand, oar, inWater: false,
            shoulder: new THREE.Vector3(side * 0.16, 0.35, 0.01), elbow: new THREE.Vector3() };
    });

    return {
        group,
        stroke(phase) {
            for (const arm of arms) {
                const { side, upper, forearm, hand, oar, shoulder, elbow } = arm;
                axis.set(side, -0.31 + 0.24 * Math.cos(phase), 0.58 * Math.sin(phase)).normalize();
                oar.quaternion.setFromUnitVectors(up, axis);
                hand.position.copy(gripOffset).applyQuaternion(oar.quaternion).add(oar.position);
                elbow.copy(hand.position).lerp(shoulder, 0.49);
                elbow.x += side * 0.078;
                elbow.y -= 0.065;
                fit(upper, shoulder, elbow, 0.054);
                fit(forearm, elbow, hand.position, 0.045);
            }
        },
        waterContacts(onEntry) {
            arms.forEach((arm, index) => {
                contact.copy(tipOffset);
                arm.oar.localToWorld(contact);
                const inWater = contact.y < 0;
                if (inWater && !arm.inWater) onEntry(index, contact);
                arm.inWater = inWater;
            });
        },
    };
}

function boat() {
    const shape = hullShape();
    const group = new THREE.Group();
    const stations = 32;
    const sides = 14;
    const row = 2 * sides + 1;
    const positions = [], colors = [], indices = [];
    const paint = color("#ece4d0"), band = color("#b4513a"), bottom = color("#743126");
    for (let i = 0; i <= stations; i++) {
        const u = -1 + 2 * i / stations;
        for (let j = -sides; j <= sides; j++) {
            const p = shape.point(u, j / sides * Math.PI / 2);
            positions.push(p.x, p.y, p.z);
            const c = p.y > shape.top(u) - 0.075 ? band : p.y < 0.035 ? bottom : paint;
            colors.push(c.r, c.g, c.b);
        }
    }
    for (let i = 0; i < stations; i++) {
        for (let j = 0; j < row - 1; j++) {
            const a = i * row + j, b = a + 1, c = a + row, d = c + 1;
            indices.push(a, b, c, b, d, c);
        }
    }
    const hullGeometry = new THREE.BufferGeometry();
    hullGeometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    hullGeometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    hullGeometry.setIndex(indices);
    hullGeometry.computeVertexNormals();
    const outer = new THREE.Mesh(hullGeometry, soak(standard(0xffffff, { vertexColors: true, roughness: 0.6 }), { key: "hull" }));
    const inner = new THREE.Mesh(hullGeometry, wood(0x9b6a42, false, { side: THREE.BackSide, roughness: 0.82 }));
    group.add(outer, inner);

    const transomPoints = [];
    for (let j = -sides; j <= sides; j++) transomPoints.push(shape.point(-1, j / sides * Math.PI / 2));
    const transom = new THREE.Shape(transomPoints.map(p => new THREE.Vector2(p.x, p.y)));
    const transomMesh = new THREE.Mesh(new THREE.ShapeGeometry(transom),
        soak(standard(0xe3d8c0, { side: THREE.DoubleSide, roughness: 0.65 }), { key: "transom" }));
    transomMesh.position.z = -shape.length / 2;
    group.add(transomMesh);

    const rim = [];
    for (let i = 0; i <= stations; i++) rim.push(shape.point(-1 + 2 * i / stations, Math.PI / 2));
    for (let i = stations - 1; i > 0; i--) rim.push(shape.point(-1 + 2 * i / stations, -Math.PI / 2));
    const trim = wood(0x6b4428, false, { roughness: 0.7 });
    group.add(new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(rim, true), 140, 0.03, 6, true), trim));

    const seat = wood(0xc59664, true, { roughness: 0.78 });
    for (const u of [-0.66, 0.04, 0.56]) {
        const y = shape.top(u) - 0.11;
        const half = shape.halfWidthAt(u, y);
        const board = new THREE.Mesh(new THREE.BoxGeometry(half * 2, 0.04, 0.2), seat);
        board.position.set(0, y, u * shape.length / 2);
        group.add(board);
    }
    const floor = wood(0x8a5c38, false, { roughness: 0.9 });
    for (const x of [-0.17, -0.06, 0.05, 0.16]) {
        const plank = new THREE.Mesh(new THREE.BoxGeometry(0.095, 0.022, 1.75), floor);
        plank.position.set(x, shape.keel(0) + 0.045, -0.12);
        group.add(plank);
    }

    const passenger = rower(shape.top(0.04) - 0.088);
    group.add(passenger.group);

    const box = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.12, 0.15), standard(0x4d6d58, { roughness: 0.6 }));
    box.position.set(-0.2, shape.keel(-0.7) + 0.12, -0.95);
    box.rotation.y = 0.25;
    const bucket = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.075, 0.16, 16, 1, true),
        standard(0x7b8b93, { side: THREE.DoubleSide, roughness: 0.55, metalness: 0.3 }));
    bucket.position.set(0.24, shape.keel(0.3) + 0.12, 0.38);
    const coil = new THREE.Mesh(new THREE.TorusGeometry(0.1, 0.024, 6, 20), standard(0xc9b085));
    coil.rotation.x = Math.PI / 2;
    coil.position.set(0, shape.keel(0.85) + 0.07, 0.9);
    group.add(box, bucket, coil);

    group.traverse(child => {
        if (child.isMesh) { child.castShadow = true; child.receiveShadow = true; }
    });
    return { group, passenger };
}

function fishGeometry() {
    const body = new THREE.SphereGeometry(1, 16, 10);
    const p = body.attributes.position;
    for (let i = 0; i < p.count; i++) {
        const z = p.getZ(i);
        const taper = z < 0 ? 1 + z * 0.55 : 1 - z * z * 0.2;
        p.setXYZ(i, p.getX(i) * 0.062 * taper, p.getY(i) * 0.05 * taper, z * 0.19);
    }
    body.computeVertexNormals();
    const tail = new THREE.BufferGeometry();
    tail.setAttribute("position", new THREE.Float32BufferAttribute([
        0, 0, -0.16, 0, 0.065, -0.3, 0, -0.06, -0.29,
        0, 0, -0.16, 0, -0.06, -0.29, 0, 0.065, -0.3,
    ], 3));
    tail.computeVertexNormals();
    const back = color("#4f5f4e"), belly = color("#c9c6aa");
    return mergeGeometries([
        { geometry: body, tint: (x, y) => back.clone().lerp(belly, smooth(-0.035, 0.03, -y)) },
        { geometry: tail, tint: back },
    ]);
}

function lilyGeometry() {
    // 叶片中心浅、叶缘深，并带一道窄缺口。
    const positions = [0, 0, 0], colors = [], indices = [];
    const center = color("#c4cf8e"), rim = color("#6a7f45");
    colors.push(center.r, center.g, center.b);
    const steps = 30;
    for (let ring = 1; ring <= 2; ring++) {
        const radius = ring === 1 ? 0.55 : 1;
        const tone = ring === 1 ? center.clone().lerp(rim, 0.45) : rim;
        for (let i = 0; i <= steps; i++) {
            const a = 0.14 + i / steps * (Math.PI * 2 - 0.28);
            const wobble = ring === 2 ? 1 + Math.sin(a * 5) * 0.02 : 1;
            positions.push(Math.cos(a) * radius * wobble, 0, -Math.sin(a) * radius * wobble);
            colors.push(tone.r, tone.g, tone.b);
        }
    }
    for (let i = 0; i < steps; i++) {
        const a = 1 + i, b = a + 1, c = a + steps + 1, d = c + 1;
        indices.push(0, a, b, a, c, b, b, c, d);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("normal", new THREE.Float32BufferAttribute(positions.map((_, i) => i % 3 === 1 ? 1 : 0), 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    geometry.setIndex(indices);
    return geometry;
}

export function shallowBay(renderer, { compact = false } = {}) {
    renderer.toneMapping = THREE.NeutralToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.shadowMap.autoUpdate = false;

    const scene = new THREE.Scene();
    scene.background = palette.haze.clone();
    scene.fog = new THREE.Fog(palette.haze, 17, 50);
    scene.environment = skyEnvironment(renderer);
    scene.environmentIntensity = 0.74;

    const sun = new THREE.DirectionalLight(palette.sun, 3.0);
    const sunTarget = new THREE.Vector3(0.9, 0, -0.4);
    sun.position.copy(sunTarget).addScaledVector(SUN, 20);
    sun.target.position.copy(sunTarget);
    sun.castShadow = true;
    sun.shadow.mapSize.setScalar(compact ? 1024 : 2048);
    Object.assign(sun.shadow.camera, { left: -7.5, right: 7.5, top: 7.5, bottom: -7.5, near: 6, far: 34 });
    sun.shadow.camera.updateProjectionMatrix();
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.025;
    sun.shadow.radius = 2.5;
    scene.add(sun, sun.target);

    const random = seeded(2417);
    const at = (t, d, lift = 0) => {
        const [x, z] = fromShore(t, d);
        return new THREE.Vector3(x, groundHeight(x, z) + lift, z);
    };

    // 石头：岸边一组大小错落的大石，少量水下石，水线附近散落卵石。
    const rockPlan = [
        { t: -2.5, d: 0.05, r: 0.82, tone: "#9a958a" },
        { t: -1.75, d: 0.7, r: 0.42, tone: "#8f8d80" },
        { t: -3.05, d: -0.7, r: 0.5, tone: "#a39d8f" },
        { t: -2.0, d: -0.25, r: 0.24, tone: "#aaa395" },
        { t: 1.75, d: -0.35, r: 0.3, tone: "#a29c8c" },
        { t: 0.55, d: 1.75, r: 0.5, tone: "#7f8a6c" },
        { t: -0.9, d: 4.6, r: 0.7, tone: "#6f7d63" },
        { t: 3.3, d: 2.5, r: 0.38, tone: "#7a8569" },
        { t: 2.6, d: 6.0, r: 0.95, tone: "#66755e" },
        { t: -4.2, d: 1.6, r: 0.55, tone: "#87877a" },
    ];
    const rockGeometries = [1, 2, 3, 4, 5].map(seed => rockGeometry(seed * 97));
    const rockMaterial = soak(standard(0xffffff, { vertexColors: true, roughness: 0.9 }), { key: "rock" });
    const rockGroups = rockGeometries.map(() => []);
    const rockFootprints = [];
    rockPlan.forEach(({ t, d, r, tone }, index) => {
        const [x, z] = fromShore(t, d);
        const y = groundHeight(x, z) - r * 0.3;
        rockGroups[index % rockGeometries.length].push({
            position: new THREE.Vector3(x, y, z),
            rotation: new THREE.Euler((random() - 0.5) * 0.3, random() * Math.PI * 2, (random() - 0.5) * 0.3),
            scale: new THREE.Vector3(r, r * (0.85 + random() * 0.3), r),
            color: color(tone),
        });
        rockFootprints.push({ x, z, radius: r * 1.1 });
    });
    rockGroups.forEach((items, index) => {
        if (items.length) scene.add(instanced(rockGeometries[index], rockMaterial, items, { cast: true }));
    });

    const pebbleGeometry = rockGeometry(911, 1);
    const pebbleTones = ["#b9b2a2", "#8e897d", "#a7967c", "#cfc7b6", "#77786d"].map(color);
    const pebbles = [];
    for (let i = 0; i < 150; i++) {
        const nearRock = rockPlan[Math.floor(random() * 5)];
        const cluster = random() < 0.45;
        const t = cluster ? nearRock.t + (random() - 0.5) * 1.6 : -5.5 + random() * 11;
        const d = cluster ? nearRock.d + (random() - 0.5) * 1.3 : -0.7 + random() ** 1.6 * 2.6;
        const size = 0.025 + random() ** 2.6 * 0.12;
        const [x, z] = fromShore(t, d);
        pebbles.push({
            position: new THREE.Vector3(x, groundHeight(x, z) - size * 0.15, z),
            rotation: new THREE.Euler(random(), random() * 6.28, random()),
            scale: new THREE.Vector3(size, size * 0.7, size * (0.8 + random() * 0.4)),
            color: pebbleTones[i % pebbleTones.length].clone().multiplyScalar(0.85 + random() * 0.3),
        });
        if (size > 0.08) rockFootprints.push({ x, z, radius: size });
    }
    scene.add(instanced(pebbleGeometry, rockMaterial, pebbles, { cast: !compact }));
    scene.add(terrain(compact, rockFootprints));

    // 水草与岸草。
    const blade = bladeGeometry();
    const weedMaterial = soak(standard(0xffffff, { side: THREE.DoubleSide, roughness: 0.8 }),
        { key: "weed", vertex: swayVertex(0.16, 0.9), blades: true });
    const weedTones = ["#5d7a3a", "#7a8a40", "#4d6b35", "#8a8a48"].map(color);
    const weeds = [];
    for (const [t, d, count, spread] of [[-1.4, 3.2, 46, 0.9], [2.5, 2.7, 36, 0.75], [0.4, 5.6, 42, 1.1], [-3.3, 2.4, 26, 0.6], [4.4, 4.4, 24, 0.7]]) {
        for (let i = 0; i < count; i++) {
            const a = random() * Math.PI * 2, r = Math.sqrt(random()) * spread;
            const position = at(t + Math.cos(a) * r, d + Math.sin(a) * r * 0.8, -0.02);
            const room = -position.y - 0.18;
            if (room < 0.15) continue;
            const height = Math.min(room, 0.3 + random() * 0.65 * (1 - r / spread * 0.5));
            weeds.push({
                position,
                rotation: new THREE.Euler((random() - 0.5) * 0.35, random() * Math.PI * 2, (random() - 0.5) * 0.35),
                scale: new THREE.Vector3(0.06 + random() * 0.045, height, 1),
                color: weedTones[i % weedTones.length].clone().multiplyScalar(0.85 + random() * 0.3),
            });
        }
    }
    scene.add(instanced(blade, weedMaterial, weeds));

    const grassMaterial = soak(standard(0xffffff, { side: THREE.DoubleSide, roughness: 0.85 }),
        { key: "grass", vertex: swayVertex(0.05, 1.6), blades: true });
    const grassTones = ["#7f9c4a", "#94a656", "#5f803c", "#b0a964"].map(color);
    const grass = [];
    // 一簇簇的草：靠水稀疏，往岸上逐渐变密。
    for (let tuft = 0; tuft < (compact ? 80 : 120); tuft++) {
        const t = -7 + random() * 14;
        const d = -0.55 - random() ** 0.8 * 5.5;
        if (-d < 1.1 && random() < 0.6) continue;
        const tone = grassTones[tuft % grassTones.length];
        const blades = 7 + Math.floor(random() * 10);
        const tall = 0.16 + random() * 0.26;
        for (let i = 0; i < blades; i++) {
            const a = random() * Math.PI * 2, r = random() ** 0.7 * 0.13;
            const [x, z] = fromShore(t + Math.cos(a) * r, d + Math.sin(a) * r);
            grass.push({
                position: new THREE.Vector3(x, groundHeight(x, z) - 0.01, z),
                rotation: new THREE.Euler(Math.sin(a) * 0.45, random() * Math.PI * 2, Math.cos(a) * 0.45),
                scale: new THREE.Vector3(0.035 + random() * 0.02, tall * (0.6 + random() * 0.55), 1),
                color: tone.clone().multiplyScalar(0.8 + random() * 0.35),
            });
        }
    }
    const reeds = [];
    for (const [t, d, count] of [[-1.1, 0.25, 26], [2.6, 0.15, 20], [-3.7, 0.55, 18]]) {
        for (let i = 0; i < count; i++) {
            const position = at(t + (random() - 0.5) * 0.9, d + (random() - 0.5) * 0.55, -0.02);
            reeds.push({
                position,
                rotation: new THREE.Euler((random() - 0.5) * 0.22, random() * Math.PI * 2, (random() - 0.5) * 0.22),
                scale: new THREE.Vector3(0.028 + random() * 0.015, 0.55 + random() * 0.7, 1),
                color: grassTones[(i + 1) % grassTones.length].clone().lerp(color("#b9a96a"), random() * 0.5),
            });
        }
    }
    scene.add(instanced(bladeGeometry(6, 0.1), grassMaterial, [...grass, ...reeds]));

    // 睡莲：靠岸浅水，大小不一，避免重叠。
    const pads = [];
    const padTones = ["#c6d6ae", "#b4c89c", "#d0d2aa", "#a8c194"].map(color);
    const padClusters = [[1.2, 1.35, 0.85], [2.7, 2.1, 0.7]];
    for (let tries = 0; pads.length < 17 && tries < 500; tries++) {
        const [ct, cd, spread] = padClusters[tries % 3 === 2 ? 1 : 0];
        const a = random() * Math.PI * 2, r = Math.sqrt(random()) * spread;
        const t = ct + Math.cos(a) * r, d = cd + Math.sin(a) * r * 0.75;
        const size = 0.085 + random() ** 1.6 * 0.17;
        const [x, z] = fromShore(t, d);
        if (pads.some(p => Math.hypot(p.position.x - x, p.position.z - z) < (p.scale.x + size) * 1.05)) continue;
        if (groundHeight(x, z) > -0.12) continue;
        pads.push({
            position: new THREE.Vector3(x, 0.012 + pads.length * 0.0004, z),
            rotation: new THREE.Euler(0, random() * Math.PI * 2, 0),
            scale: new THREE.Vector3(size, 1, size),
            color: padTones[pads.length % padTones.length].clone().multiplyScalar(0.9 + random() * 0.2),
        });
    }
    scene.add(instanced(lilyGeometry(), standard(0xffffff, { vertexColors: true, roughness: 0.48 }), pads, { cast: true }));

    // 岸上一截漂白的浮木。
    const driftwood = new THREE.Group();
    const woodMaterial = standard(0x9a8670, { roughness: 0.95 });
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.085, 1.35, 9), woodMaterial);
    trunk.rotation.z = Math.PI / 2;
    const branch = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.035, 0.42, 6), woodMaterial);
    branch.position.set(0.2, 0.03, 0.14);
    branch.rotation.set(Math.PI / 2, 0, 0.9);
    driftwood.add(trunk, branch);
    driftwood.position.copy(at(-1.2, -1.05, 0.04));
    driftwood.rotation.y = 0.35;
    driftwood.traverse(child => { child.castShadow = child.receiveShadow = true; });
    scene.add(driftwood);
    const petals = [];
    const petal = new THREE.SphereGeometry(1, 8, 6);
    petal.translate(0, 0, 1);
    const blooms = pads.filter((pad, i) => i % 4 === 1 || (i % 7 === 0 && pad.scale.x > 0.13));
    const stemMaterial = standard(0x51733b);
    for (const [index, pad] of blooms.entries()) {
        const base = pad.position.clone().add(new THREE.Vector3(0.035, 0.019, -0.02));
        const lotus = index % 2 === 0;
        const scale = lotus ? 1.9 : 1.35;
        if (lotus) {
            const height = 0.24 + index * 0.03;
            const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.016, height + 0.09, 8), stemMaterial);
            stem.position.copy(base).setY((height - 0.09) / 2);
            stem.castShadow = true;
            scene.add(stem);
            base.y = height;
        }
        for (let ring = 0; ring < 2; ring++) {
            for (let k = 0; k < 7; k++) {
                const yaw = k / 7 * Math.PI * 2 + ring * 0.45;
                petals.push({
                    position: base,
                    rotation: new THREE.Euler(-(0.35 + ring * 0.55), yaw, 0, "YXZ"),
                    scale: new THREE.Vector3(0.024, 0.012, 0.042 - ring * 0.008).multiplyScalar(scale),
                    color: lotus ? color(ring ? "#ffceda" : "#ed6e97") : color(ring ? "#fff4db" : "#f2e4cf"),
                });
            }
        }
        petals.push({ position: base.clone().setY(base.y + 0.02), scale: new THREE.Vector3(0.016, 0.012, 0.016), color: color("#e9bd4c") });
    }
    if (petals.length) scene.add(instanced(petal, standard(0xffffff, { roughness: 0.55 }), petals, { cast: true }));

    // 小船在浅湾中央来回划行。
    const vessel = boat();
    const [boatX, boatZ] = fromShore(0.1, 4.0);
    const rest = new THREE.Vector3(boatX, 0, boatZ);
    const restYaw = 0.68;
    scene.add(vessel.group);

    // 鱼：一群在船影附近慢游，另有几条独行。
    const shadowOffset = new THREE.Vector3(-SUN.x / SUN.y, 0, -SUN.z / SUN.y).multiplyScalar(1.2);
    const school = rest.clone().add(shadowOffset);
    const fishMaterial = soak(standard(0xffffff, { vertexColors: true, roughness: 0.45, metalness: 0.1, side: THREE.DoubleSide }), {
        key: "fish",
        vertex: `float bayTail = smoothstep(0.02, -0.25, position.z);
            transformed.x += sin(bayTime * 7.5 + float(gl_InstanceID) * 1.9 + position.z * 9.0) * 0.045 * bayTail;`,
    });
    const swimmers = [
        ...Array.from({ length: 6 }, (_, i) => ({ center: school, a: 0.75 + random() * 0.45, b: 0.45 + random() * 0.3,
            speed: 0.32, phase: i * 0.42 + random() * 0.2, depth: -0.42 - random() * 0.22, size: 0.85 + random() * 0.3 })),
        { center: at(-1.0, 4.0), a: 1.6, b: 0.9, speed: -0.18, phase: 1, depth: -0.65, size: 1.3 },
        { center: at(3.4, 3.4), a: 1.1, b: 0.7, speed: 0.24, phase: 3, depth: -0.5, size: 1.1 },
        { center: at(1.2, 6.5), a: 1.4, b: 1.0, speed: 0.2, phase: 5, depth: -0.8, size: 1.4 },
    ];
    const fish = new THREE.InstancedMesh(fishGeometry(), fishMaterial, swimmers.length);
    fish.castShadow = true;
    fish.frustumCulled = false;
    scene.add(fish);
    const fishDummy = new THREE.Object3D();

    const waterUniforms = {
        ...shared,
        tScene: { value: null }, tDepth: { value: null },
        viewSize: { value: new THREE.Vector2(1, 1) },
        cameraNear: { value: 0.1 }, cameraFar: { value: 90 },
        sunDir: { value: SUN }, sunColor: { value: palette.sun },
        skyTop: { value: palette.skyTop }, skyHorizon: { value: palette.skyHorizon },
        scatterColor: { value: palette.scatter }, hazeColor: { value: palette.haze },
        absorb: { value: ABSORB },
    };
    const water = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), new THREE.ShaderMaterial({
        uniforms: waterUniforms,
        vertexShader: `varying vec3 vWorld; varying vec3 vView;
            void main() {
                vec4 world = modelMatrix * vec4(position, 1.0);
                vWorld = world.xyz;
                vec4 view = viewMatrix * world;
                vView = view.xyz;
                gl_Position = projectionMatrix * view;
            }`,
        fragmentShader: `${commonGLSL}
            #include <packing>
            uniform sampler2D tScene;
            uniform sampler2D tDepth;
            uniform vec2 viewSize;
            uniform float cameraNear, cameraFar;
            uniform vec3 sunDir, sunColor, skyTop, skyHorizon, scatterColor, hazeColor, absorb;
            varying vec3 vWorld;
            varying vec3 vView;
            float noiseLayers(vec2 q, float t) { return bayNoise(q) + 0.5 * bayNoise(q * 2.13 + 5.1 - t * 0.15); }
            vec2 calmSlope(vec2 p, float t) {
                vec2 s = vec2(0.80, 0.60) * 0.018 * cos(dot(p, vec2(0.80, 0.60)) * 1.9 - t * 0.85);
                s += vec2(-0.45, 0.89) * 0.012 * cos(dot(p, vec2(-0.45, 0.89)) * 3.3 - t * 1.2);
                s += vec2(0.97, -0.24) * 0.007 * cos(dot(p, vec2(0.97, -0.24)) * 6.1 - t * 1.7);
                vec2 q = p * 2.2 + vec2(t * 0.1, -t * 0.07);
                float e = 0.06;
                float n0 = noiseLayers(q, t);
                s += vec2(noiseLayers(q + vec2(e, 0.0), t) - n0, noiseLayers(q + vec2(0.0, e), t) - n0) / e * 0.011;
                return s;
            }
            float sceneViewZ(vec2 uv) { return perspectiveDepthToViewZ(texture2D(tDepth, uv).x, cameraNear, cameraFar); }
            void main() {
                vec2 p = vWorld.xz;
                vec4 ripple = bayRippleField(p);
                vec2 slope = calmSlope(p, bayTime) + ripple.yz;
                vec3 n = normalize(vec3(-slope.x, 1.0, -slope.y));
                vec3 viewDir = normalize(cameraPosition - vWorld);
                vec2 uv = gl_FragCoord.xy / viewSize;
                float waterZ = vView.z;
                float rayScale = length(vView) / max(-vView.z, 1e-3);
                float thick0 = max(waterZ - sceneViewZ(uv), 0.0) * rayScale;

                // 屏幕空间折射：偏移量随水层变厚而增大；偏到水面以上的物体时退回原位。
                vec3 bend = (viewMatrix * vec4(n - vec3(0.0, 1.0, 0.0), 0.0)).xyz;
                vec2 aspectCorrection = vec2(viewSize.y / viewSize.x, 1.0);
                vec2 uvR = clamp(uv + bend.xy * aspectCorrection * 0.15
                    * clamp(thick0 * 0.9, 0.0, 1.0), vec2(0.0), vec2(1.0));
                float zR = sceneViewZ(uvR);
                if (zR > waterZ || (waterZ - zR) * rayScale < thick0 * 0.3) { uvR = uv; zR = sceneViewZ(uv); }
                float thick = max(waterZ - zR, 0.0) * rayScale;
                vec3 under = texture2D(tScene, uvR).rgb;

                vec3 transmit = exp(-absorb * thick);
                vec3 col = under * transmit + scatterColor * (1.0 - transmit);
                col *= 1.0 + dot(n - vec3(0.0, 1.0, 0.0), sunDir) * 1.5 + ripple.x * 5.0;
                // Break up the bright meniscus without drawing a white line across the entire shore.
                float lapping = bayNoise(p * 7.0 + vec2(bayTime * 0.19, 0.0));
                float edge = 1.0 - smoothstep(0.012, 0.065, thick0);
                col += vec3(0.58, 0.78, 0.70) * edge * smoothstep(0.36, 0.77, lapping) * 0.32;

                vec3 r = reflect(-viewDir, n);
                vec3 sky = mix(skyHorizon, skyTop, pow(clamp(r.y, 0.0, 1.0), 0.6));
                float fresnel = 0.02 + 0.98 * pow(1.0 - clamp(dot(n, viewDir), 0.0, 1.0), 5.0);
                // Broad reflected sky bands give the open water larger forms than the fine surface waves.
                vec2 reflected = p * vec2(0.34, 0.63) + r.xz * 3.2;
                float skyBands = smoothstep(0.32, 0.78, bayNoise(reflected));
                float openWater = smoothstep(0.15, 2.3, thick0);
                col = mix(col, sky, fresnel + (1.0 - fresnel) * openWater * (0.045 + skyBands * 0.13));
                float nh = max(dot(n, normalize(viewDir + sunDir)), 0.0);
                col += sunColor * min(pow(nh, 640.0) * 1.15 + pow(nh, 70.0) * 0.17, 1.2);
                col = mix(col, hazeColor, smoothstep(17.0, 50.0, length(vView)));
                gl_FragColor = vec4(col, 1.0);
                #include <tonemapping_fragment>
                #include <colorspace_fragment>
            }`,
    }));
    water.rotation.x = -Math.PI / 2;
    water.renderOrder = -10;
    scene.add(water);

    const halfFloat = renderer.extensions.has("EXT_color_buffer_float") || renderer.extensions.has("EXT_color_buffer_half_float");
    const target = new THREE.WebGLRenderTarget(1, 1, {
        type: halfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType,
        depthTexture: new THREE.DepthTexture(1, 1),
    });
    waterUniforms.tScene.value = target.texture;
    waterUniforms.tDepth.value = target.depthTexture;
    const bufferSize = new THREE.Vector2();

    const rippleSlots = shared.bayRipples.value;
    let tapIndex = 0;
    let now;
    let shadowDirty = true;

    function addRipple(slot, x, z, strength) {
        rippleSlots[slot].set(x, z, now, strength);
    }

    return {
        scene,
        focus: () => rest.clone().add(new THREE.Vector3(-0.46, 0.26, 0.72)),
        update(time) {
            if (now === time) return;
            now = time;
            shadowDirty = true;
            shared.bayTime.value = time;
            const phase = time * 2.15;
            const drift = Math.sin(time * 0.35) * 0.38 + Math.sin(phase) * 0.027;
            vessel.group.position.set(rest.x + drift * Math.sin(restYaw), 0.013 * Math.sin(phase), rest.z + drift * Math.cos(restYaw));
            vessel.group.rotation.set(Math.sin(phase) * 0.013, restYaw + Math.sin(time * 0.31) * 0.052, Math.sin(phase * 0.5) * 0.016);
            vessel.passenger.stroke(phase);
            vessel.group.updateMatrixWorld();
            vessel.passenger.waterContacts((index, point) => addRipple(TAP_SLOTS + index, point.x, point.z, 0.034));

            swimmers.forEach((s, index) => {
                const angle = time * s.speed + s.phase;
                const wobble = Math.sin(time * 0.7 + index) * 0.08;
                fishDummy.position.set(s.center.x + Math.cos(angle) * s.a + wobble, s.depth, s.center.z + Math.sin(angle) * s.b);
                const vx = -Math.sin(angle) * s.a * s.speed;
                const vz = Math.cos(angle) * s.b * s.speed;
                fishDummy.rotation.set(0, Math.atan2(vx, vz), 0);
                fishDummy.scale.setScalar(s.size);
                fishDummy.updateMatrix();
                fish.setMatrixAt(index, fishDummy.matrix);
            });
            fish.instanceMatrix.needsUpdate = true;
        },
        ripple(point) {
            addRipple(tapIndex, point.x, point.z, 0.05);
            tapIndex = (tapIndex + 1) % TAP_SLOTS;
        },
        resize() {
            renderer.getDrawingBufferSize(bufferSize);
            const scale = compact ? 0.85 : 1;
            target.setSize(Math.max(1, Math.round(bufferSize.x * scale)), Math.max(1, Math.round(bufferSize.y * scale)));
            waterUniforms.viewSize.value.copy(bufferSize);
        },
        render(camera) {
            waterUniforms.cameraNear.value = camera.near;
            waterUniforms.cameraFar.value = camera.far;
            renderer.shadowMap.needsUpdate = shadowDirty;
            water.visible = false;
            renderer.setRenderTarget(target);
            renderer.render(scene, camera);
            water.visible = true;
            renderer.setRenderTarget(null);
            renderer.render(scene, camera);
            shadowDirty = false;
        },
    };
}
