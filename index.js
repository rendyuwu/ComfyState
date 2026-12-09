import { initSettings } from "./src/settings.js";
import { initUI, renderEditor } from "./src/ui.js";
import { initTracker } from "./src/tracker.js";

(async () => {
    initSettings();
    await initUI();
    initTracker({ onChange: renderEditor });
    console.log("[ComfyState] Ready");
})();
