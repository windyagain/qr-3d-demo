import * as THREE from "./vendor/three.module.min.js";

import { shallowBay } from "./bay.js";

const viewport = document.querySelector("#scene");
const note = document.querySelector("#scene-note");
const coarse = matchMedia("(pointer: coarse)").matches;
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

function mount(renderer) {
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, coarse ? 1.5 : 2));
    const bay = shallowBay(renderer, { compact: coarse });
    const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 90);
    const view = { azimuth: 0, pitch: null, zoom: 1, spin: 0 };
    const focus = new THREE.Vector3();
    let portrait = false;

    function placeCamera() {
        portrait = camera.aspect < 1;
        camera.fov = portrait ? 50 : 38;
        if (view.pitch === null) {
            view.pitch = portrait ? 1.02 : 0.73;
            view.azimuth = portrait ? -0.6 : -0.22;
        }
        focus.copy(bay.focus(portrait));
        const halfV = THREE.MathUtils.degToRad(camera.fov / 2);
        const halfH = Math.atan(Math.tan(halfV) * camera.aspect);
        // 竖屏按水平方向取景，横屏按垂直方向取景，主景小船始终完整。
        const distance = (portrait ? 2.75 / Math.tan(halfH) : 2.8 / Math.tan(halfV)) / view.zoom;
        const flat = Math.cos(view.pitch) * distance;
        camera.position.set(focus.x + Math.sin(view.azimuth) * flat, focus.y + Math.sin(view.pitch) * distance,
            focus.z + Math.cos(view.azimuth) * flat);
        camera.lookAt(focus);
        camera.updateProjectionMatrix();
    }

    viewport.append(renderer.domElement);
    new ResizeObserver(() => {
        const width = viewport.clientWidth;
        const height = viewport.clientHeight;
        if (!width || !height) return;
        const wasPortrait = portrait;
        camera.aspect = width / height;
        if ((camera.aspect < 1) !== wasPortrait) view.pitch = null;
        renderer.setSize(width, height, false);
        bay.resize();
        placeCamera();
    }).observe(viewport);

    const canvas = renderer.domElement;
    const ray = new THREE.Raycaster();
    const waterLevel = new THREE.Plane(new THREE.Vector3(0, 1, 0));
    const hit = new THREE.Vector3();
    let drag = null;
    canvas.addEventListener("pointerdown", event => {
        drag = { id: event.pointerId, x: event.clientX, y: event.clientY, distance: 0 };
        view.spin = 0;
        canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener("pointermove", event => {
        if (drag?.id !== event.pointerId) return;
        const dx = event.clientX - drag.x;
        const dy = event.clientY - drag.y;
        drag.distance += Math.hypot(dx, dy);
        view.spin = -dx * 0.005;
        view.azimuth += view.spin;
        if (event.pointerType === "mouse") view.pitch = THREE.MathUtils.clamp(view.pitch + dy * 0.004, 0.62, 1.32);
        drag.x = event.clientX;
        drag.y = event.clientY;
        placeCamera();
    });
    canvas.addEventListener("pointerup", event => {
        if (drag?.id !== event.pointerId) return;
        const tap = drag.distance < 8;
        drag = null;
        if (!tap) return;
        view.spin = 0;
        if (reducedMotion.matches) return;
        const rect = canvas.getBoundingClientRect();
        ray.setFromCamera(new THREE.Vector2(
            2 * (event.clientX - rect.left) / rect.width - 1,
            1 - 2 * (event.clientY - rect.top) / rect.height,
        ), camera);
        if (ray.ray.intersectPlane(waterLevel, hit)) bay.ripple(hit);
    });
    canvas.addEventListener("pointercancel", () => { drag = null; });
    canvas.addEventListener("lostpointercapture", () => { drag = null; });
    canvas.addEventListener("wheel", event => {
        event.preventDefault();
        view.zoom = THREE.MathUtils.clamp(view.zoom * Math.exp(-event.deltaY * 0.001), 0.75, 1.7);
        placeCamera();
    }, { passive: false });

    const start = performance.now();
    let thumbnail = document.querySelector(".bay-thumbnail");
    const frame = () => {
        if (!drag && Math.abs(view.spin) > 1e-4) {
            view.azimuth += view.spin;
            view.spin *= reducedMotion.matches ? 0 : 0.93;
            placeCamera();
        }
        bay.update(reducedMotion.matches ? 0 : (performance.now() - start) / 1000);
        bay.render(camera);
        if (thumbnail && canvas.width > 0 && canvas.height > 0) {
            const preview = document.createElement("canvas");
            preview.width = 224;
            preview.height = 126;
            preview.getContext("2d").drawImage(canvas, 0, 0, preview.width, preview.height);
            thumbnail.style.backgroundImage = `url(${preview.toDataURL("image/jpeg", .85)})`;
            thumbnail = null;
        }
    };
    // 展厅滚出视口时暂停渲染，省电。
    new IntersectionObserver(([entry]) => {
        renderer.setAnimationLoop(entry.isIntersecting ? frame : null);
    }).observe(viewport);
    note.textContent = coarse ? "轻点水面泛起涟漪，左右拖动环看浅湾。" : "轻点水面泛起涟漪，拖动环看浅湾，滚轮缩放。";
}

try {
    mount(new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" }));
} catch (error) {
    note.textContent = "当前设备未启用 WebGL 2，无法显示 3D 预览。";
    console.error(error);
}
