const FACE_API_SCRIPT =
  "https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.15/dist/face-api.min.js";
const MODEL_URL =
  "https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.15/model/";

type TfLike = {
  setBackend: (name: string) => Promise<boolean>;
  ready: () => Promise<void>;
  setWasmPaths?: (path: string) => void;
  version_core?: string;
  getBackend?: () => string;
};

type FaceApi = {
  tf: TfLike;
  nets: {
    tinyFaceDetector: { loadFromUri: (uri: string) => Promise<unknown> };
    faceLandmark68Net: { loadFromUri: (uri: string) => Promise<unknown> };
    faceRecognitionNet: { loadFromUri: (uri: string) => Promise<unknown> };
  };
  TinyFaceDetectorOptions: new (opts?: { inputSize?: number; scoreThreshold?: number }) => unknown;
  detectSingleFace: (
    input: HTMLVideoElement | HTMLCanvasElement,
    options?: unknown,
  ) => {
    withFaceLandmarks: () => {
      withFaceDescriptor: () => Promise<{ descriptor: Float32Array } | undefined>;
    };
  };
};

declare global {
  interface Window {
    faceapi?: FaceApi;
  }
}

let modelsReady: Promise<FaceApi> | null = null;

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${src}"]`);
    if (existing) {
      if (window.faceapi) {
        resolve();
        return;
      }
      existing.addEventListener("load", () => resolve());
      existing.addEventListener("error", () => reject(new Error("Failed to load face-api script")));
      return;
    }
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Failed to load face-api script"));
    document.head.appendChild(script);
  });
}

async function initTfBackend(tf: TfLike): Promise<void> {
  const wasmVersion = tf.version_core || "4.22.0";
  const wasmPath = `https://cdn.jsdelivr.net/npm/@tensorflow/tfjs-backend-wasm@${wasmVersion}/dist/`;

  // Prefer WebGL; if unavailable, initialize WASM paths then try wasm; finally CPU.
  const candidates = ["webgl", "wasm", "cpu"] as const;

  for (const backend of candidates) {
    try {
      if (backend === "wasm" && typeof tf.setWasmPaths === "function") {
        tf.setWasmPaths(wasmPath);
      }
      const ok = await tf.setBackend(backend);
      if (!ok) continue;
      await tf.ready();
      return;
    } catch {
      // try next backend
    }
  }

  // Last resort: wait for whatever default TF picks
  await tf.ready();
}

export async function loadFaceApi(): Promise<FaceApi> {
  if (!modelsReady) {
    modelsReady = (async () => {
      if (!window.faceapi) {
        await loadScript(FACE_API_SCRIPT);
      }
      const api = window.faceapi;
      if (!api?.tf) throw new Error("face-api failed to initialize");

      await initTfBackend(api.tf);

      await Promise.all([
        api.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
        api.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
        api.nets.faceRecognitionNet.loadFromUri(MODEL_URL),
      ]);
      return api;
    })().catch((err) => {
      modelsReady = null;
      throw err;
    });
  }
  return modelsReady;
}

export async function detectFaceDescriptor(
  input: HTMLVideoElement | HTMLCanvasElement,
): Promise<Float32Array | null> {
  const faceapi = await loadFaceApi();
  const detection = await faceapi
    .detectSingleFace(
      input,
      new faceapi.TinyFaceDetectorOptions({ inputSize: 160, scoreThreshold: 0.45 }),
    )
    .withFaceLandmarks()
    .withFaceDescriptor();
  return detection?.descriptor ?? null;
}

export function averageDescriptors(descriptors: Float32Array[]): number[] {
  if (descriptors.length === 0) return [];
  const len = descriptors[0]!.length;
  const avg = new Array(len).fill(0);
  for (const d of descriptors) {
    for (let i = 0; i < len; i++) avg[i] += d[i]!;
  }
  for (let i = 0; i < len; i++) avg[i] /= descriptors.length;
  return avg;
}

export function captureJpeg(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  quality = 0.72,
): string {
  canvas.width = video.videoWidth || 640;
  canvas.height = video.videoHeight || 480;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas not available");
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", quality);
}

export function getCurrentPosition(): Promise<{ lat: number; lng: number } | null> {
  return new Promise((resolve) => {
    if (!navigator.geolocation) {
      resolve(null);
      return;
    }
    // Short timeout so punch is never blocked waiting on GPS
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      () => resolve(null),
      { enableHighAccuracy: false, timeout: 2000, maximumAge: 60_000 },
    );
  });
}
