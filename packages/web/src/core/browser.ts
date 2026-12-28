import {
  createSoundOutput,
  takeOverMameSound,
  type MameSound,
  type MameSoundScope,
} from "../audio/mame-sound";
import { loadCoreBundle } from "./loader";
import { MameCore } from "./mame-core";
import { mountRom } from "./rom";
import { loadScoreMap, type ScoreMapResponse } from "./scoremap";
import type { CoreModule } from "./module";
import type { Core } from "./types";

export interface BrowserCoreInit {
  /** Directory URL holding manifest.json and mame<driver>.{js,wasm}. */
  coreBaseUrl: string;
  /** URL of the ROM zip for the driver. */
  romZipUrl: string;
  /**
   * Extra zips MAME needs beside the driver's own (a clone's parent set, or a
   * device/bios ROM). Mounted into the same `-rompath`; `name` must be the MAME
   * set name (the zip base name MAME matches on).
   */
  extraRomZips?: readonly { url: string; name: string }[];
  driver: string;
  /** Fixed args from buildMameArgs(). */
  args: readonly string[];
  romPath: string;
  romZipName: string;
  /**
   * Arm the netplay frame gate at load so the machine freezes at boot and the
   * lockstep drives every frame (T24, docs/03). Solo leaves this unset.
   */
  netplay?: boolean;
  /**
   * The canvas MAME/SDL renders into. Must already be in the DOM before boot,
   * since SDL creates the WebGL context during runtime init.
   */
  canvas?: unknown;
  /**
   * URL of this driver's scoremap (T32b), e.g. `/static/scoremap/gridlee.json`.
   * A 404 means the driver has no live score; a malformed one is logged and
   * ignored so a data error cannot stop the game from booting.
   */
  scoreMapUrl?: string;
}

export interface BrowserCoreDeps {
  fetchImpl?: typeof fetch;
  /** Loads the generated classic <script> and resolves once it has run. */
  loadScript?: (url: string) => Promise<void>;
}

/** Default loader: seed global Module, append <script src>, await load. */
function injectScript(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = url;
    el.async = false;
    el.onload = () => resolve();
    el.onerror = () => reject(new Error(`failed to load core script ${url}`));
    document.head.appendChild(el);
  });
}

/**
 * Fetch, verify and boot a stock core bundle in a browser tab. The stock
 * Emscripten build is not MODULARIZE'd: it reads a pre-seeded global `Module`,
 * runs preRun (where we mount the ROM) and auto-starts main.
 */
/**
 * MAME's SDL3 WebGL backend cannot render without a WebGL context. Probe a
 * throwaway canvas so a browser with WebGL disabled fails with a clear message
 * instead of an opaque "video_init failed" from the core.
 */
function requireWebgl(): void {
  if (typeof document === "undefined") return; // non-DOM environment (tests)
  const probe = document.createElement("canvas");
  const gl =
    probe.getContext("webgl2") ??
    probe.getContext("webgl") ??
    probe.getContext("experimental-webgl");
  if (!gl) {
    throw new Error(
      "WebGL is unavailable in this browser; MAME needs WebGL to render. " +
        "Enable hardware acceleration (or GPU/WebGL) and reload.",
    );
  }
}

export async function loadBrowserCore(
  init: BrowserCoreInit,
  deps: BrowserCoreDeps = {},
): Promise<Core> {
  requireWebgl();
  const doFetch = deps.fetchImpl ?? fetch;
  const loadScript = deps.loadScript ?? injectScript;
  const trace = (stage: string): void => {
    if ((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV) {
      console.info(`[core] ${stage}`);
    }
  };

  trace("fetching manifest");
  const manifestJson = await (
    await doFetch(`${init.coreBaseUrl}/manifest.json`)
  ).json();
  trace("fetching rom");
  const romZip = new Uint8Array(
    await (await doFetch(init.romZipUrl)).arrayBuffer(),
  );
  // Parent-set / device ROMs are separate zips MAME looks up by name; fetch and
  // mount them alongside the game zip so a clone or MCU-bearing driver boots.
  const extraRoms = await Promise.all(
    (init.extraRomZips ?? []).map(async (ref) => ({
      name: ref.name,
      bytes: new Uint8Array(
        await (await doFetch(ref.url)).arrayBuffer(),
      ),
    })),
  );
  // The scoremap is optional (T32b): a 404 or a malformed file must not stop the
  // game from booting, so a parse error is logged and the driver just has no
  // live score.
  let score: Awaited<ReturnType<typeof loadScoreMap>> = undefined;
  try {
    score = await loadScoreMap(
      init.scoreMapUrl,
      (url) => doFetch(url) as unknown as Promise<ScoreMapResponse>,
    );
  } catch (error) {
    console.warn(`[core] ignoring malformed scoremap: ${String(error)}`);
  }

  let sound: MameSound | null = null;
  const source = {
    manifestJson,
    fetchArtifact: async (name: string): Promise<Uint8Array> =>
      new Uint8Array(
        await (await doFetch(`${init.coreBaseUrl}/${name}`)).arrayBuffer(),
      ),
    createModule: async (
      manifest: unknown,
      args: readonly string[],
    ): Promise<CoreModule> => {
      // The build names the glue after MAME's project (`mame<driver>.js`) but
      // emits `<driver>.js` when that target is not used; always trust the
      // manifest's artifact list rather than guessing.
      const artifacts =
        (manifest as { artifacts?: Record<string, string> }).artifacts ?? {};
      const jsName =
        Object.keys(artifacts).find((name) => name.endsWith(".js")) ??
        `mame${init.driver}.js`;
      let timer: ReturnType<typeof setTimeout>;
      let settle!: (module: CoreModule) => void;
      let abort!: (reason: Error) => void;
      const ready = new Promise<CoreModule>((resolve, reject) => {
        settle = (module) => {
          clearTimeout(timer);
          resolve(module);
        };
        abort = (reason) => {
          clearTimeout(timer);
          reject(reason);
        };
        timer = setTimeout(
          () => abort(new Error("core did not finish booting within 90s")),
          90_000,
        );
      });
      const config: Record<string, unknown> = {
        arguments: [...args],
        ...(init.canvas ? { canvas: init.canvas } : {}),
        // Mount at runtime init, not preRun: the ROM needs `Module.FS`, which is
        // only present once the runtime is up. This still runs before MAME's
        // callMain() starts the machine.
        onRuntimeInitialized: () => {
          try {
            mountRom(
              config as unknown as CoreModule,
              init.romPath,
              init.romZipName,
              romZip,
            );
            for (const extra of extraRoms) {
              mountRom(
                config as unknown as CoreModule,
                init.romPath,
                extra.name,
                extra.bytes,
              );
            }
          } catch (error) {
            abort(error instanceof Error ? error : new Error(String(error)));
            return;
          }
          const output = typeof window === "undefined" ? null : createSoundOutput(window);
          if (output) {
            sound = takeOverMameSound(window as MameSoundScope, config as unknown as CoreModule, output);
          }
          // T53: arm netplay *during* runtime init, before the generated glue
          // calls callMain(). callMain constructs MAME and calls
          // emscripten_set_main_loop(), so arming after loadCoreBundle resolves
          // can let the machine advance a frame on a slow/throttled tab. The
          // native hook only records the request when no machine exists yet and
          // activates on the first main-loop tick (docs/03 "Start").
          if (init.netplay) {
            (config as unknown as CoreModule).netplay?.enable();
          }
          settle(config as unknown as CoreModule);
        },
        onAbort: (what: unknown) =>
          abort(new Error(`core runtime aborted: ${String(what)}`)),
      };
      (globalThis as Record<string, unknown>).Module = config;
      trace(`loading script ${jsName}`);
      await loadScript(`${init.coreBaseUrl}/${jsName}`);
      trace("script loaded, awaiting runtime");
      return ready;
    },
  };

  trace("verifying artifacts + booting");
  const bundle = await loadCoreBundle(source, init.args);
  trace("runtime ready");
  // Netplay was armed in onRuntimeInitialized above, before callMain could let
  // MAME free-run (T53). If the build has no netplay hooks there is nothing to
  // arm; the capability error surfaces on the first Core.step.
  return new MameCore(bundle.module, {
    args: init.args,
    romPath: init.romPath,
    romZipName: init.romZipName,
    score,
    sound,
  });
}
