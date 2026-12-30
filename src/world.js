import * as THREE from "three";
import { bindRenderSettings } from "./game-loop.js";
import { createAtmosphere } from "./atmosphere.js";
import { createCameraDirector } from "../runtime/camera-director.js";
import { RENDER_TIER } from "../runtime/render-tier.js";
import { createSceneRenderer } from "../runtime/scene-renderer.js";

// Renderer, scene, camera and resize. Use one shared setup for the whole game.
export function createWorld(canvas) {
  const renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true });
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.toneMappingExposure = 1.15;
  bindRenderSettings(renderer);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x101722);
  const atmosphere = createAtmosphere(scene); // Disabled until atmosphere.set({enabled:true,...}).

  const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 500);
  const cameraDirector = createCameraDirector(camera);
  const cameraRig = cameraDirector.define("gameplay", { preset: "fixed" });
  cameraRig.snap();

  // Safety net: if game code drops createSceneRenderer and calls renderer.render(scene, camera)
  // directly on PC, route through the shared HDR MSAA/AO/bloom pipeline automatically.
  // Stays idle whenever createSceneRenderer or EffectComposer is used, or on mobile.
  const rawRender = renderer.render.bind(renderer);
  renderer.__hmRawRender = rawRender;
  let autoView = null;
  renderer.render = function (renderScene, renderCamera) {
    if (
      RENDER_TIER === "pc" &&
      renderer.autoClear &&
      renderer.getRenderTarget() === null &&
      renderScene === scene &&
      renderCamera === camera &&
      renderCamera &&
      renderCamera.isPerspectiveCamera &&
      scene.children.length > 0 &&
      !(scene.userData && scene.userData.__hmUsingSceneRenderer)
    ) {
      if (!autoView) {
        const profile = (scene.userData && scene.userData.hmShadingProfile) || "default";
        autoView = createSceneRenderer(renderer, scene, camera, { profile: profile });
        scene.userData.__hmUsingSceneRenderer = false;
        scene.userData.__hmAutoSceneRenderer = autoView;
      }
      autoView.render();
      return;
    }
    rawRender(renderScene, renderCamera);
  };

  function resize() {
    const width = window.innerWidth;
    const height = window.innerHeight;
    renderer.setSize(width, height, false);
    cameraDirector.resize(width, height);
  }
  window.addEventListener("resize", resize);
  resize();

  return { renderer: renderer, scene: scene, camera: camera, cameraRig: cameraRig, cameraDirector: cameraDirector, atmosphere: atmosphere };
}
