import { initAgentBeacon } from "./beacon";

const script = document.currentScript as HTMLScriptElement | null;
initAgentBeacon({ endpoint: script?.dataset.endpoint || (script?.src ? new URL("e", script.src.replace(/\/+$/, "")).pathname : undefined) });
