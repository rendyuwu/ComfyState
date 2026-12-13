import { initSettings } from "./src/settings.js";
import { initUI, renderEditor } from "./src/ui.js";
import { initTracker } from "./src/tracker.js";
import { initGenerator } from "./src/generator.js";

(async () => {
    initSettings();
    await initUI();
    initTracker({ onChange: renderEditor });
    initGenerator();
    console.log("[ComfyState] Ready");
})();
